export interface SpeechRecognitionResultAlternativeLike {
  transcript: string;
}

export interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionResultAlternativeLike;
}

export interface SpeechRecognitionEventLike {
  resultIndex?: number;
  results: ArrayLike<SpeechRecognitionResultLike>;
}

export interface SpeechRecognitionErrorEventLike {
  error: string;
  message?: string;
}

export interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

export type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

export interface SpeechSynthesisUtteranceLike {
  text: string;
  lang: string;
  rate: number;
  pitch: number;
  voice?: SpeechSynthesisVoiceLike | null;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: (() => void) | null;
}

export interface SpeechSynthesisVoiceLike {
  lang: string;
  name?: string;
}

export interface SpeechSynthesisLike {
  speak(utterance: SpeechSynthesisUtteranceLike): void;
  cancel(): void;
  getVoices?(): SpeechSynthesisVoiceLike[];
  speaking?: boolean;
}

export function getDefaultRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function getDefaultSpeechSynthesis(): SpeechSynthesisLike | null {
  if (typeof window === "undefined") return null;
  return (window as unknown as { speechSynthesis?: SpeechSynthesisLike }).speechSynthesis ?? null;
}

function createDefaultUtterance(text: string): SpeechSynthesisUtteranceLike {
  if (typeof SpeechSynthesisUtterance !== "undefined") {
    return new SpeechSynthesisUtterance(text) as unknown as SpeechSynthesisUtteranceLike;
  }
  return {
    text,
    lang: "en-IN",
    rate: 1,
    pitch: 1,
    voice: null,
    onstart: null,
    onend: null,
    onerror: null,
  };
}

/**
 * Strips raw Markdown, table pipes/separators, and noisy symbols so replies sound natural when read aloud.
 * Preserves order IDs (ORD-...), rupee totals (₹389), dish names, and restaurant names.
 */
export function stripMarkdownForSpeech(raw: string): string {
  if (!raw) return "";
  const lines = raw.split("\n");
  const out: string[] = [];
  let inTable = false;
  let tableNoted = false;

  for (const line of lines) {
    const trimmed = line.trim();
    const isTableSep = /^\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/.test(trimmed);
    const isTableRow = trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.includes("|");

    if (isTableSep || (inTable && isTableRow)) {
      inTable = true;
      if (!tableNoted) {
        out.push("Options are shown in the table on screen.");
        tableNoted = true;
      }
      continue;
    }

    if (inTable && !isTableRow) {
      inTable = false;
      tableNoted = false;
    }

    // If next line might be a table header, skip standalone header lines with multiple pipes
    if (trimmed.includes("|") && (trimmed.match(/\|/g)?.length ?? 0) >= 2) {
      inTable = true;
      if (!tableNoted) {
        out.push("Options are shown in the table on screen.");
        tableNoted = true;
      }
      continue;
    }

    const cleaned = trimmed
      .replace(/^\s*[-*•]\s+/, "")
      .replace(/^\s*#+\s+/, "")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/\*([^*\n]+)\*/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/[⚠️✅🎉🍽️🛒]/g, "")
      .replace(/₹\s*/g, "rupees ")
      .replace(/\s+/g, " ")
      .trim();

    if (cleaned) out.push(cleaned);
  }

  return out.join(". ").replace(/\.\s*\./g, ".").replace(/\s+/g, " ").trim();
}

export function mergeDraftWithTranscript(draft: string, transcript: string): string {
  const cleanTranscript = transcript.trim();
  if (!cleanTranscript) return draft;
  const cleanDraft = draft.trim();
  if (!cleanDraft) return cleanTranscript;
  return `${cleanDraft} ${cleanTranscript}`;
}

export function formatVoiceError(errorCode: string): string {
  switch (errorCode) {
    case "not-allowed":
    case "service-not-allowed":
      return "Microphone permission was denied. You can still type and send messages normally.";
    case "audio-capture":
      return "No microphone was found. You can still type and send messages normally.";
    case "no-speech":
      return "No speech detected. Try again or type your message.";
    case "network":
      return "Voice recognition network error. You can keep typing and sending normally.";
    case "aborted":
      return "";
    default:
      return "Voice input couldn't complete. You can keep typing and sending normally.";
  }
}

export interface VoiceInputOptions {
  lang?: string;
  getRecognitionCtor?: () => SpeechRecognitionCtor | null;
  onBeforeStart?: () => void;
  onListeningChange?: (listening: boolean) => void;
  onInterim?: (text: string) => void;
  onFinalTranscript?: (mergedDraft: string, rawTranscript: string) => void;
  onDraftRestore?: (draft: string) => void;
  onError?: (message: string) => void;
}

export class VoiceInputController {
  private readonly lang: string;
  private readonly getRecognitionCtor: () => SpeechRecognitionCtor | null;
  private readonly options: VoiceInputOptions;
  private recognition: SpeechRecognitionLike | null = null;
  private listening = false;
  private sessionId = 0;
  private cancelledSession = false;
  private draftBeforeStart = "";
  private finalSegments: string[] = [];
  private processedKeys = new Set<string>();

  constructor(options: VoiceInputOptions = {}) {
    this.lang = options.lang ?? "en-IN";
    this.getRecognitionCtor = options.getRecognitionCtor ?? getDefaultRecognitionCtor;
    this.options = options;
  }

  public isSupported(): boolean {
    return this.getRecognitionCtor() !== null;
  }

  public isListening(): boolean {
    return this.listening;
  }

  public start(currentDraft: string): boolean {
    const Ctor = this.getRecognitionCtor();
    if (!Ctor) {
      this.options.onError?.(
        "Voice input is not supported in this browser. You can type and send messages normally."
      );
      return false;
    }

    // Ensure speech playback stops before opening the microphone
    this.options.onBeforeStart?.();

    if (this.listening) {
      this.stop();
    }

    this.sessionId += 1;
    const activeSession = this.sessionId;
    this.cancelledSession = false;
    this.draftBeforeStart = currentDraft;
    this.finalSegments = [];
    this.processedKeys.clear();
    this.options.onError?.("");
    this.options.onInterim?.("");

    let recognition: SpeechRecognitionLike;
    try {
      recognition = new Ctor();
    } catch {
      this.options.onError?.(
        "Voice input could not start in this browser. You can still type and send messages."
      );
      this.options.onDraftRestore?.(this.draftBeforeStart);
      return false;
    }

    this.recognition = recognition;
    recognition.lang = this.lang;
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      if (this.sessionId !== activeSession || this.cancelledSession) return;
      this.listening = true;
      this.options.onListeningChange?.(true);
    };

    recognition.onresult = (event) => {
      // Ignore late events from cancelled or superseded sessions
      if (this.sessionId !== activeSession || this.cancelledSession) return;
      const startIdx = typeof event.resultIndex === "number" ? event.resultIndex : 0;
      let interim = "";

      for (let i = startIdx; i < event.results.length; i++) {
        const res = event.results[i];
        const text = res?.[0]?.transcript?.trim() ?? "";
        if (!text) continue;

        if (res.isFinal) {
          const dedupKey = `${i}:${text.toLowerCase()}`;
          if (!this.processedKeys.has(dedupKey)) {
            this.processedKeys.add(dedupKey);
            this.finalSegments.push(text);
          }
        } else {
          interim = interim ? `${interim} ${text}` : text;
        }
      }

      this.options.onInterim?.(interim);
      if (this.finalSegments.length > 0) {
        const combined = this.finalSegments.join(" ").trim();
        this.options.onFinalTranscript?.(
          mergeDraftWithTranscript(this.draftBeforeStart, combined),
          combined
        );
      }
    };

    recognition.onerror = (event) => {
      if (this.sessionId !== activeSession || this.cancelledSession) return;
      this.listening = false;
      this.recognition = null;
      this.options.onListeningChange?.(false);
      this.options.onInterim?.("");
      // Preserve any typed draft when recording fails or permission is denied
      this.options.onDraftRestore?.(this.draftBeforeStart);
      const msg = formatVoiceError(event.error);
      if (msg) this.options.onError?.(msg);
    };

    recognition.onend = () => {
      if (this.sessionId !== activeSession) return;
      this.listening = false;
      this.recognition = null;
      this.options.onListeningChange?.(false);
      this.options.onInterim?.("");
    };

    try {
      recognition.start();
      // Some mock/browser implementations don't fire onstart synchronously
      if (!this.cancelledSession && this.sessionId === activeSession && this.recognition === recognition) {
        this.listening = true;
        this.options.onListeningChange?.(true);
      }
      return true;
    } catch {
      this.listening = false;
      this.recognition = null;
      this.options.onListeningChange?.(false);
      this.options.onDraftRestore?.(this.draftBeforeStart);
      this.options.onError?.("Could not access microphone. You can still type and send messages.");
      return false;
    }
  }

  public stop(): void {
    const rec = this.recognition;
    if (!rec) return;
    this.listening = false;
    this.options.onListeningChange?.(false);
    this.options.onInterim?.("");
    try {
      rec.stop();
    } catch {
      // ignore
    }
  }

  public cancel(): void {
    const wasActive = this.listening || this.recognition !== null;
    this.cancelledSession = true;
    this.sessionId += 1;
    const rec = this.recognition;
    this.recognition = null;
    this.listening = false;
    this.options.onListeningChange?.(false);
    this.options.onInterim?.("");
    if (wasActive) {
      this.options.onDraftRestore?.(this.draftBeforeStart);
    }
    try {
      rec?.abort();
    } catch {
      // ignore
    }
  }
}

export interface SpeechOutputOptions {
  lang?: string;
  getSynthesis?: () => SpeechSynthesisLike | null;
  createUtterance?: (text: string) => SpeechSynthesisUtteranceLike;
  isMicActive?: () => boolean;
  onSpeakingChange?: (speaking: boolean) => void;
}

export class SpeechOutputController {
  private readonly lang: string;
  private readonly getSynthesis: () => SpeechSynthesisLike | null;
  private readonly createUtterance: (text: string) => SpeechSynthesisUtteranceLike;
  private readonly options: SpeechOutputOptions;
  private enabled = false;
  private speaking = false;
  private lastSpokenTurnId: string | null = null;

  constructor(options: SpeechOutputOptions = {}) {
    this.lang = options.lang ?? "en-IN";
    this.getSynthesis = options.getSynthesis ?? getDefaultSpeechSynthesis;
    this.createUtterance = options.createUtterance ?? createDefaultUtterance;
    this.options = options;
  }

  public isSupported(): boolean {
    return this.getSynthesis() !== null;
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public isSpeaking(): boolean {
    return this.speaking;
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.stop();
    }
  }

  public speakTurn(turnId: string, rawReply: string): boolean {
    if (!this.enabled) return false;
    if (!turnId || this.lastSpokenTurnId === turnId) return false;
    if (this.options.isMicActive?.()) return false;

    const synth = this.getSynthesis();
    if (!synth) return false;

    const spokenText = stripMarkdownForSpeech(rawReply);
    if (!spokenText) return false;

    this.lastSpokenTurnId = turnId;
    this.stop();

    const utterance = this.createUtterance(spokenText);
    utterance.lang = this.lang;
    utterance.rate = 1;
    utterance.pitch = 1;

    const voices = synth.getVoices?.() ?? [];
    const indianVoice =
      voices.find((v) => v.lang.toLowerCase() === "en-in") ??
      voices.find((v) => v.lang.toLowerCase().startsWith("en-in")) ??
      voices.find((v) => v.lang.toLowerCase().startsWith("hi-in")) ??
      voices.find((v) => v.lang.toLowerCase().startsWith("en"));
    if (indianVoice) {
      utterance.voice = indianVoice;
    }

    utterance.onstart = () => {
      this.speaking = true;
      this.options.onSpeakingChange?.(true);
    };
    utterance.onend = () => {
      this.speaking = false;
      this.options.onSpeakingChange?.(false);
    };
    utterance.onerror = () => {
      this.speaking = false;
      this.options.onSpeakingChange?.(false);
    };

    try {
      synth.speak(utterance);
      this.speaking = true;
      this.options.onSpeakingChange?.(true);
      return true;
    } catch {
      this.speaking = false;
      this.options.onSpeakingChange?.(false);
      return false;
    }
  }

  public stop(): void {
    const synth = this.getSynthesis();
    try {
      synth?.cancel();
    } catch {
      // ignore
    }
    if (this.speaking) {
      this.speaking = false;
      this.options.onSpeakingChange?.(false);
    }
  }

  public reset(): void {
    this.stop();
    this.lastSpokenTurnId = null;
  }
}
