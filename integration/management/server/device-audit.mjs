import { hasJsonType, readJson, RequestError } from './http.mjs';

export const DEVICE_AUDIT_PATH = '/api/management/device-audits';
const DEVICE_AUDIT_BODY_LIMIT = 16 * 1024;

export async function deviceAuditBody(req) {
  if (req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) {
    throw new RequestError(400, 'invalid-audit');
  }
  return readJson(req, DEVICE_AUDIT_BODY_LIMIT, 'invalid-audit');
}
