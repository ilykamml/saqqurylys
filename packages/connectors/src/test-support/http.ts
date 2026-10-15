import dns from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
import type { TestContext } from "node:test";
import { Agent, MockAgent } from "undici";

/** Stub network replies below SafeHttpClient, retaining its real DNS, redirect and streamed-byte policy. */
export function mockPublicHttp(t: TestContext, addresses: Record<string, string> = {}): { agent: MockAgent; lookups: string[] } {
  // MockAgent delegates through its own Agent; keep that dispatch outside the prototype interception.
  const transport = new Agent();
  transport.dispatch = transport.dispatch.bind(transport);
  const agent = new MockAgent({ agent: transport });
  agent.disableNetConnect();
  const lookups: string[] = [];
  const lookup = t.mock.method(dns, "lookup", async (host: string) => {
    lookups.push(host);
    const address = addresses[host] ?? "8.8.8.8";
    return [{ address, family: address.includes(":") ? 6 : 4 }];
  });
  syncBuiltinESMExports();
  const dispatch = t.mock.method(Agent.prototype, "dispatch", (options: Parameters<Agent["dispatch"]>[0], handler: Parameters<Agent["dispatch"]>[1]) => agent.dispatch(options, handler));
  t.after(async () => {
    dispatch.mock.restore(); lookup.mock.restore(); syncBuiltinESMExports();
    await agent.close();
  });
  return { agent, lookups };
}
