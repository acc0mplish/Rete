import { validReport } from '../registry/mobile-state.mjs';
import { BODY_LIMIT, hasJsonType, readJson, RequestError } from './http.mjs';

export async function mobileReportBody(req) {
  if (process.env.RETE_MOBILE_REPORTS !== '1') {
    throw new RequestError(404, 'not-found');
  }
  if (req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) {
    throw new RequestError(400, 'invalid-report');
  }
  const body = await readJson(req, BODY_LIMIT, 'invalid-report');
  if (!validReport(body)) throw new RequestError(400, 'invalid-report');
  return body;
}
