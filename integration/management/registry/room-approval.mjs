import { KeyObject, sign, verify } from "node:crypto";
import { Buffer } from "node:buffer";

const tokenPattern = /^([A-Za-z0-9_-]{1,256})\.([A-Za-z0-9_-]{86})$/;

function approvalPayload({ roomId, generation, viewer, expiresAt }) {
  if (typeof roomId !== "string" || !/^[a-z0-9-]{1,64}$/.test(roomId) ||
      !Number.isSafeInteger(generation) || generation < 0 ||
      (viewer !== 1 && viewer !== 2 && viewer !== 3) ||
      !Number.isSafeInteger(expiresAt) || expiresAt < 0) return;
  return Buffer.from(JSON.stringify(["rete:synthetic-room-control:v1", roomId, generation, viewer, expiresAt]));
}

export function signRoomApproval(privateKey, claims) {
  const payload = approvalPayload(claims);
  if (!payload || !(privateKey instanceof KeyObject) ||
      privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ed25519") {
    throw new TypeError("Invalid room approval key or claims");
  }
  return [payload, sign(null, payload, privateKey)].map(bytes => bytes.toString("base64url")).join(".");
}

export function verifyRoomApproval(publicKey, token, proposal, now) {
  if (!(publicKey instanceof KeyObject) || publicKey.type !== "public" || publicKey.asymmetricKeyType !== "ed25519" ||
      typeof token !== "string" || token.length > 343 || !Number.isSafeInteger(now) || now < 0) return;
  const match = tokenPattern.exec(token);
  if (!match || match[0] !== token) return;
  const [, encodedPayload, encodedSignature] = match;
  const payload = Buffer.from(encodedPayload, "base64url");
  const signature = Buffer.from(encodedSignature, "base64url");
  if (payload.toString("base64url") !== encodedPayload ||
      signature.toString("base64url") !== encodedSignature) return;

  let fields;
  try {
    fields = JSON.parse(payload.toString("utf8"));
  } catch {
    return;
  }
  if (!Array.isArray(fields) || fields.length !== 5) return;
  const [, roomId, generation, viewer, expiresAt] = fields;
  const canonical = approvalPayload({ roomId, generation, viewer, expiresAt });
  if (!canonical?.equals(payload) || expiresAt <= now ||
      roomId !== proposal?.roomId || generation !== proposal.generation ||
      viewer !== proposal.viewer || !verify(null, payload, publicKey, signature)) return;
  return expiresAt;
}
