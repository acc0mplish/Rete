#import <AppKit/AppKit.h>
#import "otp_panel.h"
#import "otp_panel_form.h"

static BOOL parentVisible(NSWindow *parent) {
    return parent.isVisible && !parent.isMiniaturized &&
           (parent.occlusionState & NSWindowOcclusionStateVisible) != 0;
}

static void cleanup(void (^step)(void)) {
    @try { step(); } @catch (NSException *exception) {}
}

@interface ReteOtpPanel : NSObject <NSWindowDelegate>
- (BOOL)openForParent:(NSWindow *)parent registering:(BOOL)registering korean:(BOOL)korean;
- (void)finish:(BOOL)lock;
@end

static ReteOtpPanel *activePanel;

@implementation ReteOtpPanel {
    @public uint64_t token;
    @private
    __weak NSWindow *_parent;
    NSPanel *_panel;
    ReteOtpPanelForm *_form;
    NSMutableArray<void (^)(void)> *_removeObservers;
    ReteOtpTimeout *_timeout;
    BOOL _registering;
    id _keyMonitor;
    BOOL _submitting, _closing;
}

- (void)finish:(BOOL)lock {
    if (activePanel != self || _closing) return;
    _closing = YES;
    cleanup(^{ [self->_form clear]; });
    rete_otp_panel_close(token, lock);

    cleanup(^{ [self->_timeout invalidate]; });
    _timeout = nil;
    if (_keyMonitor) cleanup(^{ [NSEvent removeMonitor:self->_keyMonitor]; });
    _keyMonitor = nil;
    for (void (^remove)(void) in _removeObservers) cleanup(remove);
    _removeObservers = nil;

    cleanup(^{ self->_panel.delegate = nil; });
    cleanup(^{ [self->_panel orderOut:nil]; });
    cleanup(^{ [self->_panel.parentWindow removeChildWindow:self->_panel]; });
    _form = nil;
    _panel = nil;
    activePanel = nil;
}

- (BOOL)checkCurrent {
    if (activePanel != self || _closing) return NO;
    @try {
        if (NSApp.isActive && parentVisible(_parent) && _panel.isVisible &&
            _panel.parentWindow == _parent && rete_otp_panel_current(token)) return YES;
    } @catch (NSException *exception) {}
    [self finish:YES];
    return NO;
}

- (void)observe:(NSNotificationName)name center:(NSNotificationCenter *)center object:(id)object {
    __weak ReteOtpPanel *weakSelf = self;
    id observer = [center addObserverForName:name object:object queue:nil
                                usingBlock:^(__unused NSNotification *notification) {
        if (NSThread.isMainThread) [weakSelf finish:YES];
        else dispatch_async(dispatch_get_main_queue(), ^{ [weakSelf finish:YES]; });
    }];
    [_removeObservers addObject:^{ [center removeObserver:observer]; }];
}

- (void)cancel:(id)sender { [self finish:NO]; }
- (void)screenLocked:(NSNotification *)notification { [self finish:YES]; }

- (void)windowWillClose:(NSNotification *)notification { [self finish:NO]; }

- (void)complete:(BOOL)success {
    if (![self checkCurrent] || !_submitting) return;
    @try {
        if (success && !_registering) {
            __weak ReteOtpPanel *weakSelf = self;
            if (![_timeout armForToken:token expire:^{ [weakSelf finish:YES]; }]) {
                [self finish:YES];
                return;
            }
        }
        [_form showResultForToken:token success:success];
        if ([self checkCurrent]) {
            _submitting = NO;
            _form.confirmButton.enabled = !success;
        }
    } @catch (NSException *exception) {
        [self finish:YES];
    }
}

- (void)confirm:(id)sender {
    if (_submitting || ![self checkCurrent]) return;
    @try {
        if (!_form.confirmButton.enabled) return;
        _submitting = YES;
        _form.confirmButton.enabled = NO;
        __weak ReteOtpPanel *weakSelf = self;
        if (![_form submitToken:token completion:^(BOOL success) { [weakSelf complete:success]; }]) {
            _submitting = NO;
            _form.confirmButton.enabled = YES;
        }
    } @catch (NSException *exception) {
        [self finish:YES];
    }
}

- (BOOL)openForParent:(NSWindow *)parent registering:(BOOL)registering korean:(BOOL)korean {
    _parent = parent;
    _registering = registering;
    _removeObservers = [NSMutableArray array];
    _form = [[ReteOtpPanelForm alloc] initWithRegistering:registering korean:korean];
    NSView *view = _form.view;
    NSButton *confirm = _form.confirmButton;
    NSButton *cancel = _form.cancelButton;
    if (!view || !confirm || !cancel) return NO;

    NSSize size = view.fittingSize;
    size.width = MAX(size.width, NSWidth(view.frame));
    size.height = MAX(size.height, NSHeight(view.frame));
    _panel = [[NSPanel alloc] initWithContentRect:(NSRect){NSZeroPoint, size}
                                       styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable
                                         backing:NSBackingStoreBuffered defer:NO];
    _panel.title = korean ? @"인증 코드" : @"Authenticator Code";
    _panel.releasedWhenClosed = NO;
    _panel.restorable = NO;
    _panel.delegate = self;
    _panel.contentView = view;
    confirm.target = self;
    confirm.action = @selector(confirm:);
    confirm.keyEquivalent = @"\r";
    _panel.defaultButtonCell = (NSButtonCell *)confirm.cell;
    cancel.target = self;
    cancel.action = @selector(cancel:);
    cancel.keyEquivalent = @"\033";
    NSNotificationCenter *local = NSNotificationCenter.defaultCenter;
    [self observe:NSApplicationDidResignActiveNotification center:local object:NSApp];
    [self observe:NSWindowWillCloseNotification center:local object:parent];
    [self observe:NSWindowWillMiniaturizeNotification center:local object:parent];
    NSNotificationCenter *workspace = NSWorkspace.sharedWorkspace.notificationCenter;
    [self observe:NSWorkspaceWillSleepNotification center:workspace object:nil];
    [self observe:NSWorkspaceScreensDidSleepNotification center:workspace object:nil];
    [self observe:NSWorkspaceSessionDidResignActiveNotification center:workspace object:nil];
    NSDistributedNotificationCenter *distributed = NSDistributedNotificationCenter.defaultCenter;
    NSString *lockName = @"com.apple.screenIsLocked";
    [distributed addObserver:self selector:@selector(screenLocked:) name:lockName object:nil
           suspensionBehavior:NSNotificationSuspensionBehaviorDeliverImmediately];
    __weak ReteOtpPanel *observer = self;
    [_removeObservers addObject:^{ [distributed removeObserver:observer name:lockName object:nil]; }];
    __weak ReteOtpPanel *weakSelf = self;
    _keyMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskKeyDown
                                                     handler:^NSEvent *(NSEvent *event) {
        @try {
            NSEventModifierFlags flags = event.modifierFlags &
                (NSEventModifierFlagControl | NSEventModifierFlagShift |
                 NSEventModifierFlagOption | NSEventModifierFlagCommand);
            if (weakSelf && flags == (NSEventModifierFlagControl | NSEventModifierFlagShift) &&
                event.keyCode == 0x25 /* kVK_ANSI_L */) {
                [weakSelf finish:YES];
                return nil;
            }
            return event;
        } @catch (NSException *exception) {
            [weakSelf finish:YES];
            return nil;
        }
    }];
    if (!_keyMonitor || !NSApp.isActive || !parent.isKeyWindow ||
        !parentVisible(parent) || !rete_otp_panel_current(token)) return NO;
    NSRect frame = parent.frame;
    [_panel setFrameOrigin:NSMakePoint(NSMidX(frame) - NSWidth(_panel.frame) / 2,
                                       NSMidY(frame) - NSHeight(_panel.frame) / 2)];
    [parent addChildWindow:_panel ordered:NSWindowAbove];
    [_panel makeKeyAndOrderFront:nil];
    if (_panel.firstResponder == _panel) [_panel selectNextKeyView:nil];

    _timeout = [ReteOtpTimeout new];
    if (![_timeout startForWindow:_panel check:^{ [weakSelf checkCurrent]; }]) return NO;
    return [self checkCurrent];
}
@end

int rete_otp_panel_open(void *parent, uint64_t token, int registering, int korean) {
    ReteOtpPanel *controller = nil;
    @try {
        if (!NSThread.isMainThread || !parent || activePanel) return 0;
        NSWindow *window = (__bridge NSWindow *)parent;
        if (![window isKindOfClass:NSWindow.class] || !NSApp.isActive ||
            !window.isKeyWindow || !parentVisible(window) || !rete_otp_panel_current(token)) return 0;
        controller = [ReteOtpPanel new];
        controller->token = token;
        activePanel = controller;
        if ([controller openForParent:window registering:registering != 0 korean:korean != 0]) return 1;
    } @catch (NSException *exception) {}
    [controller finish:NO];
    return 0;
}
