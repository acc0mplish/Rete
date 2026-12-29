#import <AppKit/AppKit.h>
#import "otp_panel.h"

@implementation ReteOtpTimeout {
    NSTimer *_safety;
    dispatch_source_t _deadline;
    void (^_check)(void);
}

- (void)recheck:(NSNotification *)notification {
    if (!NSThread.isMainThread) {
        dispatch_async(dispatch_get_main_queue(), ^{ [self recheck:nil]; });
        return;
    }
    if (_check) _check();
}

- (BOOL)startForWindow:(NSWindow *)window check:(void (^)(void))check {
    _check = [check copy];
    NSNotificationCenter *local = NSNotificationCenter.defaultCenter;
    [local addObserver:self selector:@selector(recheck:)
                  name:NSWindowDidBecomeKeyNotification object:window];
    [local addObserver:self selector:@selector(recheck:)
                  name:NSApplicationDidBecomeActiveNotification object:NSApp];
    NSNotificationCenter *workspace = NSWorkspace.sharedWorkspace.notificationCenter;
    [workspace addObserver:self selector:@selector(recheck:)
                      name:NSWorkspaceDidWakeNotification object:nil];
    [workspace addObserver:self selector:@selector(recheck:)
                      name:NSWorkspaceScreensDidWakeNotification object:nil];
    _safety = [NSTimer timerWithTimeInterval:0.05 repeats:YES block:^(__unused NSTimer *timer) {
        check();
    }];
    if (!_safety) return NO;
    [NSRunLoop.mainRunLoop addTimer:_safety forMode:NSRunLoopCommonModes];
    return YES;
}

- (BOOL)armForToken:(uint64_t)token expire:(void (^)(void))expire {
    // Anchor before the checked Rust call so waiting for state cannot extend display.
    dispatch_time_t base = dispatch_time(DISPATCH_TIME_NOW, 0);
    uint64_t remaining = rete_otp_panel_remaining_ns(token);
    if (!remaining || remaining > UINT64_C(10) * NSEC_PER_SEC || _deadline) return NO;
    _deadline = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0,
                                       DISPATCH_TIMER_STRICT, dispatch_get_main_queue());
    if (!_deadline) return NO;
    dispatch_source_set_event_handler(_deadline, expire);
    dispatch_source_set_timer(_deadline, dispatch_time(base, (int64_t)remaining),
                              DISPATCH_TIME_FOREVER, 0);
    dispatch_activate(_deadline);
    return YES;
}

- (void)invalidate {
    _check = nil;
    if (_deadline) dispatch_source_cancel(_deadline);
    _deadline = nil;
    [_safety invalidate];
    _safety = nil;
    [NSNotificationCenter.defaultCenter removeObserver:self];
    [NSWorkspace.sharedWorkspace.notificationCenter removeObserver:self];
}
@end
