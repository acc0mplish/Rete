#ifndef RETE_OTP_PANEL_H
#define RETE_OTP_PANEL_H

#include <stddef.h>
#include <stdint.h>

#ifdef __OBJC__
#import <Foundation/Foundation.h>
@class NSWindow;
@interface ReteOtpTimeout : NSObject
- (BOOL)startForWindow:(NSWindow *)window check:(void (^)(void))check;
- (BOOL)armForToken:(uint64_t)token expire:(void (^)(void))expire;
- (void)invalidate;
@end
#endif

#ifdef __cplusplus
extern "C" {
#endif

/*
 * Native managed-OTP panel ABI. Boolean results are 1 or 0. Panics and
 * Objective-C exceptions must not cross this boundary.
 *
 * Lifecycle:
 * - At most one token/panel may be active. open must run on the main thread,
 *   borrows parent (an NSWindow) only for the call, and starts no I/O.
 * - current returns 1 only while token's captured grant, display validity,
 *   and panel state still permit showing it.
 * - close releases only a matching token. lock == 0 is a normal close;
 *   lock != 0 also invalidates authorization and emits the fixed
 *   "rete-otp-lock" event only for the matching generation.
 * - submit runs synchronously, may block on storage/audit, and must be called
 *   off the main thread. alias and input are borrowed length-delimited bytes,
 *   not C strings; no caller memory is retained, and bounded copies are wiped.
 * - take consumes the single result after validity and receipt audit checks.
 *   Lend six writable bytes exclusively until return. A valid buffer holds
 *   six ASCII bytes on success and six zero bytes on failure.
 *   A receipt records an authorized audit commit. It cannot attest to
 *   buffer delivery, display, or observation by a user.
 *
 * Never log or transmit alias, input, secret, or code. No code crosses into
 * the webview or JavaScript.
 */
int rete_otp_panel_open(void *parent, uint64_t token, int registering, int korean);
int rete_otp_panel_current(uint64_t token);
// Zero denies display. A positive duration is never an authorization grant.
uint64_t rete_otp_panel_remaining_ns(uint64_t token);
void rete_otp_panel_close(uint64_t token, int lock);
int rete_otp_panel_submit(uint64_t token, const uint8_t *alias, size_t alias_len,
                          const uint8_t *input, size_t input_len);
int rete_otp_panel_take(uint64_t token, uint8_t *out, size_t capacity);

#ifdef __cplusplus
}
#endif

#endif
