import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { store } from "../src/db/store.js";
import { computePayableTotal } from "../src/lib/guardrails.js";
import { createApp } from "../src/server.js";

async function startServer() {
  const { app, simulator } = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: async () => {
      simulator.stopAll();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

async function connectMcp(baseUrl: string, budget = 5000) {
  const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ diet: "veg", allergens: [], city: "Bengaluru", budget }),
  });
  const { token } = (await tokRes.json()) as { token: string };
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };

  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: "mcp-two-step-test", version: "1.0.0" });
  await client.connect(transport);
  return { client, headers, close: () => client.close() };
}

function parseErr(res: Awaited<ReturnType<Client["callTool"]>>) {
  assert.equal(res.isError, true, "Expected isError=true");
  const txt = (res.content as Array<{ text?: string }>)[0]?.text ?? "{}";
  return JSON.parse(txt) as {
    ok: boolean;
    code: string;
    error: string;
    details?: {
      confirmation_id?: string;
      second_confirmation_id?: string;
      approval_stage?: number;
      total?: number;
    } | null;
  };
}

async function getOrderCount(baseUrl: string, headers: Record<string, string>) {
  const data = (await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as {
    orders: unknown[];
  };
  return data.orders.length;
}

test("Direct MCP ₹2,521 two-step approval, replay, invalid proof, and concurrent final calls", async () => {
  const { baseUrl, close } = await startServer();
  const mcp = await connectMcp(baseUrl, 5000);

  try {
    await mcp.client.callTool({ name: "add_to_cart", arguments: { dish_id: "D0001", quantity: 7 } });

    // 1. Initial preview withholds second_confirmation_id
    const prevRes = await mcp.client.callTool({ name: "preview_order", arguments: {} });
    assert.notEqual(prevRes.isError, true);
    const prev = prevRes.structuredContent as {
      confirmation_id: string;
      second_confirmation_id: string | null;
      requires_second_confirmation: boolean;
      warning: string | null;
      total: number;
    };
    assert.equal(prev.total, 2521);
    assert.equal(prev.requires_second_confirmation, true);
    assert.equal(prev.second_confirmation_id, null);
    assert.match(prev.warning ?? "", /two separate approvals/i);
    assert.equal(await getOrderCount(baseUrl, mcp.headers), 0);

    // 2. Premature guessed proof before stage 1 fails and leaves 0 orders
    const guessedErr = parseErr(
      await mcp.client.callTool({
        name: "place_order",
        arguments: { confirmation_id: prev.confirmation_id, second_confirmation_id: "cfm2_guess" },
      })
    );
    assert.equal(guessedErr.code, "SECOND_CONFIRMATION_REQUIRED");
    assert.equal(guessedErr.details?.second_confirmation_id, undefined);
    assert.equal(await getOrderCount(baseUrl, mcp.headers), 0);

    // 3. First approval call records stage 1 and returns second_confirmation_id (0 orders)
    const first = parseErr(
      await mcp.client.callTool({
        name: "place_order",
        arguments: { confirmation_id: prev.confirmation_id },
      })
    );
    assert.equal(first.code, "SECOND_CONFIRMATION_REQUIRED");
    assert.equal(first.details?.approval_stage, 1);
    const proof = first.details?.second_confirmation_id;
    assert.ok(proof && proof.startsWith("cfm2_"));
    assert.equal(await getOrderCount(baseUrl, mcp.headers), 0);

    // 4. Replaying first approval call never places an order
    const replay1 = parseErr(
      await mcp.client.callTool({
        name: "place_order",
        arguments: { confirmation_id: prev.confirmation_id },
      })
    );
    assert.equal(replay1.code, "SECOND_CONFIRMATION_REQUIRED");
    assert.equal(replay1.details?.second_confirmation_id, proof);
    assert.equal(await getOrderCount(baseUrl, mcp.headers), 0);

    // 5. Invalid second_confirmation_id rejected (0 orders)
    const badProof = parseErr(
      await mcp.client.callTool({
        name: "place_order",
        arguments: { confirmation_id: prev.confirmation_id, second_confirmation_id: "cfm2_wrong" },
      })
    );
    assert.equal(badProof.code, "INVALID_SECOND_CONFIRMATION");
    assert.equal(await getOrderCount(baseUrl, mcp.headers), 0);

    // 6. Concurrent final calls place EXACTLY 1 order
    const [c1, c2] = await Promise.all([
      mcp.client.callTool({
        name: "place_order",
        arguments: { confirmation_id: prev.confirmation_id, second_confirmation_id: proof },
      }),
      mcp.client.callTool({
        name: "place_order",
        arguments: { confirmation_id: prev.confirmation_id, second_confirmation_id: proof },
      }),
    ]);
    const successes = [c1, c2].filter((r) => !r.isError);
    const failures = [c1, c2].filter((r) => r.isError);
    assert.equal(successes.length, 1);
    assert.equal(failures.length, 1);
    assert.equal(parseErr(failures[0]).code, "CONFIRMATION_USED");
    assert.equal(await getOrderCount(baseUrl, mcp.headers), 1);

    // 7. Retry final call never creates a duplicate
    const retry = parseErr(
      await mcp.client.callTool({
        name: "place_order",
        arguments: { confirmation_id: prev.confirmation_id, second_confirmation_id: proof },
      })
    );
    assert.equal(retry.code, "CONFIRMATION_USED");
    assert.equal(await getOrderCount(baseUrl, mcp.headers), 1);
  } finally {
    await mcp.close();
    await close();
  }
});

test("Direct MCP two-step guards: expiry, cart change, address change, and wrong-user proof", async () => {
  const { baseUrl, close } = await startServer();

  try {
    // 1. Expiry after stage 1
    {
      const mcp = await connectMcp(baseUrl, 5000);
      await mcp.client.callTool({ name: "add_to_cart", arguments: { dish_id: "D0001", quantity: 7 } });
      const prev = (await mcp.client.callTool({ name: "preview_order", arguments: {} }))
        .structuredContent as { confirmation_id: string };
      const first = parseErr(
        await mcp.client.callTool({ name: "place_order", arguments: { confirmation_id: prev.confirmation_id } })
      );
      store.confirmations.get(prev.confirmation_id)!.expiresAt = Date.now() - 1000;
      const expErr = parseErr(
        await mcp.client.callTool({
          name: "place_order",
          arguments: {
            confirmation_id: prev.confirmation_id,
            second_confirmation_id: first.details!.second_confirmation_id!,
          },
        })
      );
      assert.equal(expErr.code, "CONFIRMATION_EXPIRED");
      assert.equal(await getOrderCount(baseUrl, mcp.headers), 0);
      await mcp.close();
    }

    // 2. Cart change after stage 1
    {
      const mcp = await connectMcp(baseUrl, 5000);
      await mcp.client.callTool({ name: "add_to_cart", arguments: { dish_id: "D0001", quantity: 7 } });
      const prev = (await mcp.client.callTool({ name: "preview_order", arguments: {} }))
        .structuredContent as { confirmation_id: string };
      const first = parseErr(
        await mcp.client.callTool({ name: "place_order", arguments: { confirmation_id: prev.confirmation_id } })
      );
      await mcp.client.callTool({ name: "add_to_cart", arguments: { dish_id: "D0001", quantity: 1 } });
      const changedErr = parseErr(
        await mcp.client.callTool({
          name: "place_order",
          arguments: {
            confirmation_id: prev.confirmation_id,
            second_confirmation_id: first.details!.second_confirmation_id!,
          },
        })
      );
      assert.ok(["CONFIRMATION_USED", "CART_CHANGED"].includes(changedErr.code));
      assert.equal(await getOrderCount(baseUrl, mcp.headers), 0);
      await mcp.close();
    }

    // 3. Address change after stage 1
    {
      const mcp = await connectMcp(baseUrl, 5000);
      await mcp.client.callTool({ name: "add_to_cart", arguments: { dish_id: "D0001", quantity: 7 } });
      const prev = (await mcp.client.callTool({ name: "preview_order", arguments: {} }))
        .structuredContent as { confirmation_id: string };
      const first = parseErr(
        await mcp.client.callTool({ name: "place_order", arguments: { confirmation_id: prev.confirmation_id } })
      );
      const addrErr = parseErr(
        await mcp.client.callTool({
          name: "place_order",
          arguments: {
            confirmation_id: prev.confirmation_id,
            second_confirmation_id: first.details!.second_confirmation_id!,
            delivery_address: "Indiranagar, Bengaluru",
          },
        })
      );
      assert.equal(addrErr.code, "ADDRESS_CHANGED");
      assert.equal(await getOrderCount(baseUrl, mcp.headers), 0);
      await mcp.close();
    }

    // 4. Wrong-user proof
    {
      const mcpA = await connectMcp(baseUrl, 5000);
      const mcpB = await connectMcp(baseUrl, 5000);
      await mcpA.client.callTool({ name: "add_to_cart", arguments: { dish_id: "D0001", quantity: 7 } });
      await mcpB.client.callTool({ name: "add_to_cart", arguments: { dish_id: "D0001", quantity: 7 } });
      const prevA = (await mcpA.client.callTool({ name: "preview_order", arguments: {} }))
        .structuredContent as { confirmation_id: string };
      const firstA = parseErr(
        await mcpA.client.callTool({ name: "place_order", arguments: { confirmation_id: prevA.confirmation_id } })
      );
      const wrongUser = parseErr(
        await mcpB.client.callTool({
          name: "place_order",
          arguments: {
            confirmation_id: prevA.confirmation_id,
            second_confirmation_id: firstA.details!.second_confirmation_id!,
          },
        })
      );
      assert.equal(wrongUser.code, "INVALID_CONFIRMATION");
      assert.equal(await getOrderCount(baseUrl, mcpA.headers), 0);
      assert.equal(await getOrderCount(baseUrl, mcpB.headers), 0);
      await mcpA.close();
      await mcpB.close();
    }
  } finally {
    await close();
  }
});

test("Direct MCP ₹2,000 vs ₹2,001 boundary", async () => {
  const { baseUrl, close } = await startServer();

  // Create two deterministic test dishes on open R001 with exact payable totals of ₹2,000 and ₹2,001
  // Find integer subtotals whose payable (subtotal + round(subtotal*0.05) + 0) equals 2000 and 2001
  let sub2000 = 0;
  let sub2001 = 0;
  for (let s = 1850; s <= 1950; s++) {
    const t = computePayableTotal(s).total;
    if (t === 2000) sub2000 = s;
    if (t === 2001) sub2001 = s;
  }
  assert.ok(sub2000 > 0 && sub2001 > 0);

  const origD1 = store.dishes.get("D0001")!;
  const origPrice = origD1.price;

  try {
    // ₹2,000 -> single approval places 1 order
    origD1.price = sub2000;
    const mcp2000 = await connectMcp(baseUrl, 5000);
    await mcp2000.client.callTool({ name: "add_to_cart", arguments: { dish_id: "D0001", quantity: 1 } });
    const prev2000 = (await mcp2000.client.callTool({ name: "preview_order", arguments: {} }))
      .structuredContent as { confirmation_id: string; requires_second_confirmation: boolean; total: number };
    assert.equal(prev2000.total, 2000);
    assert.equal(prev2000.requires_second_confirmation, false);
    const placed2000 = await mcp2000.client.callTool({
      name: "place_order",
      arguments: { confirmation_id: prev2000.confirmation_id },
    });
    assert.notEqual(placed2000.isError, true);
    assert.equal(await getOrderCount(baseUrl, mcp2000.headers), 1);
    await mcp2000.close();

    // ₹2,001 -> requires two separate approval calls
    origD1.price = sub2001;
    const mcp2001 = await connectMcp(baseUrl, 5000);
    await mcp2001.client.callTool({ name: "add_to_cart", arguments: { dish_id: "D0001", quantity: 1 } });
    const prev2001 = (await mcp2001.client.callTool({ name: "preview_order", arguments: {} }))
      .structuredContent as {
      confirmation_id: string;
      second_confirmation_id: string | null;
      requires_second_confirmation: boolean;
      total: number;
    };
    assert.equal(prev2001.total, 2001);
    assert.equal(prev2001.requires_second_confirmation, true);
    assert.equal(prev2001.second_confirmation_id, null);

    const step1 = parseErr(
      await mcp2001.client.callTool({
        name: "place_order",
        arguments: { confirmation_id: prev2001.confirmation_id },
      })
    );
    assert.equal(step1.code, "SECOND_CONFIRMATION_REQUIRED");
    assert.equal(await getOrderCount(baseUrl, mcp2001.headers), 0);

    const step2 = await mcp2001.client.callTool({
      name: "place_order",
      arguments: {
        confirmation_id: prev2001.confirmation_id,
        second_confirmation_id: step1.details!.second_confirmation_id!,
      },
    });
    assert.notEqual(step2.isError, true);
    assert.equal(await getOrderCount(baseUrl, mcp2001.headers), 1);
    await mcp2001.close();
  } finally {
    origD1.price = origPrice;
    await close();
  }
});
