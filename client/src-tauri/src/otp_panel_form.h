#ifndef RETE_OTP_PANEL_FORM_H
#define RETE_OTP_PANEL_FORM_H

#import <AppKit/AppKit.h>
#include <stdint.h>

/*
 * Native OTP form owned by the panel shell. Use only on the main thread.
 *
 * Lifecycle:
 * - initWithRegistering:korean: builds the unshown form and returns nil on
 *   failure. view, confirmButton, and cancelButton are retained by the form
 *   and remain valid until the form is released.
 * - The form must not pre-wire its buttons. The shell owns the panel window,
 *   observers, keyboard handling, and the buttons' target/action wiring.
 * - submitToken:completion: copies the bounded field contents and queues the
 *   background submit. It returns YES only when work was accepted; completion
 *   then runs on the main thread once with the result. It returns NO without
 *   calling completion when a submit is pending or input cannot be queued.
 * - showResultForToken:success: applies only a pending submit's result on the
 *   main thread. On a successful display request it takes the one-shot code
 *   into native UI only; stale results and failures show no secret.
 * - clear resets fields, displayed text, and pending state; it does not close
 *   the window, release the runtime token, or remove observers.
 *
 * Never log or copy alias, input, secret, or code. AppKit's internal text
 * copies are best-effort and are not claimed to be wiped.
 */
@interface ReteOtpPanelForm : NSObject

- (instancetype)initWithRegistering:(BOOL)registering korean:(BOOL)korean;
- (NSView *)view;
- (NSButton *)confirmButton;
- (NSButton *)cancelButton;
- (BOOL)submitToken:(uint64_t)token completion:(void (^)(BOOL success))completion;
- (void)showResultForToken:(uint64_t)token success:(BOOL)success;
- (void)clear;

@end

#endif
