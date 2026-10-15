import { timingSafeEqual } from "node:crypto";
import { eveChannel } from "eve/channels/eve";
import type { AuthFn } from "eve/channels/auth";

const serviceAuth: AuthFn<Request> = (request) => {
  const expected = process.env.ANALYSIS_SERVICE_TOKEN ?? "";
  const supplied = request.headers.get("authorization")?.replace(/^Bearer /i, "") ?? "";
  const suppliedBytes = Buffer.from(supplied);
  const expectedBytes = Buffer.from(expected);
  if (expected.length < 32 || suppliedBytes.byteLength !== expectedBytes.byteLength || !timingSafeEqual(suppliedBytes, expectedBytes)) return null;
  const snapshotId = request.headers.get("x-saq-analysis-snapshot") ?? "";
  if (!/^[a-f0-9]{64}$/.test(snapshotId)) return null;
  return { authenticator: "saq-analysis-service", principalId: "analysis-worker", principalType: "service", attributes: { snapshotId } };
};

export default eveChannel({ auth: serviceAuth });
