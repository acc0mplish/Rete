#import "otp_panel_form.h"
#import "otp_panel.h"
#include <string.h>

BOOL reteOtpQueueSubmission(uint64_t token, NSString *alias, NSString *input,
                            void (^completion)(BOOL));

static void restrictEditor(NSTextView *editor) {
    editor.allowsUndo = NO;
    editor.automaticTextCompletionEnabled = NO;
    editor.automaticSpellingCorrectionEnabled = NO;
    editor.continuousSpellCheckingEnabled = NO;
    editor.grammarCheckingEnabled = NO;
    editor.automaticTextReplacementEnabled = NO;
    editor.automaticQuoteSubstitutionEnabled = NO;
    editor.automaticDashSubstitutionEnabled = NO;
    editor.automaticLinkDetectionEnabled = NO;
    editor.smartInsertDeleteEnabled = NO;
    [editor unregisterDraggedTypes];
}

@interface ReteOtpAliasEditor : NSTextView
@end

@implementation ReteOtpAliasEditor
- (void)copy:(id)sender {}
- (void)cut:(id)sender {}
- (NSArray<NSPasteboardType> *)writablePasteboardTypes { return @[]; }
- (BOOL)writeSelectionToPasteboard:(NSPasteboard *)board type:(NSPasteboardType)type { return NO; }
- (BOOL)dragSelectionWithEvent:(NSEvent *)event offset:(NSSize)offset slideBack:(BOOL)slideBack {
    return NO;
}
@end

@interface ReteOtpAliasCell : NSTextFieldCell
@end

@implementation ReteOtpAliasCell {
    ReteOtpAliasEditor *_editor;
}
- (NSTextView *)fieldEditorForView:(NSView *)view {
    if (!_editor) {
        _editor = [[ReteOtpAliasEditor alloc] initWithFrame:NSZeroRect];
        _editor.fieldEditor = YES;
    }
    return _editor;
}
@end

static void clearField(NSTextField *field) {
    NSText *editor = field.currentEditor;
    [field abortEditing];
    editor.string = @"";
    field.stringValue = @"";
}

// AppKit can defer drawing until after the completion callback returns.
@interface ReteOtpStatus : NSTextField
@property(nonatomic) uint64_t displayToken;
@end

@implementation ReteOtpStatus
- (void)drawRect:(NSRect)dirtyRect {
    if (_displayToken && !rete_otp_panel_current(_displayToken)) return;
    [super drawRect:dirtyRect];
}
@end

@interface ReteOtpPanelForm () <NSTextFieldDelegate>
@end

@implementation ReteOtpPanelForm {
    NSView *_view;
    NSTextField *_alias;
    NSSecureTextField *_input;
    ReteOtpStatus *_status;
    NSButton *_confirmButton;
    NSButton *_cancelButton;
    BOOL _korean;
    BOOL _registering;
    BOOL _pending;
}

- (instancetype)initWithRegistering:(BOOL)registering korean:(BOOL)korean {
    self = [super init];
    if (!self) return nil;
    @try {
        _korean = korean;
        _registering = registering;
        _view = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 420, 260)];
        NSTextField *scope = [NSTextField wrappingLabelWithString:korean
            ? @"OTP는 이 Mac 사용자와 동일한 앱에 저장됩니다. 조직을 바꿔도 같은 별칭은 같은 항목을 조회할 수 있습니다."
            : @"OTP is stored for this Mac user and app. The same alias may refer to the same entry across organizations."];
        scope.frame = NSMakeRect(20, 186, 380, 56);
        [_view addSubview:scope];
        _alias = [[NSTextField alloc] initWithFrame:NSMakeRect(20, 150, 380, 24)];
        _alias.cell = [[ReteOtpAliasCell alloc] initTextCell:@""];
        _alias.bezeled = YES;
        _alias.editable = YES;
        _alias.placeholderString = korean ? @"현재 별칭 (1–48자)" : @"Current alias (1–48 characters)";
        [self configureField:_alias];
        if (registering) {
            _input = [[NSSecureTextField alloc] initWithFrame:NSMakeRect(20, 114, 380, 24)];
            _input.placeholderString = korean ? @"OTP 키 또는 otpauth URI 붙여넣기" : @"Paste an OTP key or otpauth URI";
            [self configureField:_input];
        }
        _status = [[ReteOtpStatus alloc] initWithFrame:NSMakeRect(20, 58, 380, 42)];
        _status.bezeled = NO;
        _status.drawsBackground = NO;
        _status.editable = NO;
        _status.selectable = NO;
        _status.maximumNumberOfLines = 2;
        [_view addSubview:_status];
        _confirmButton = [NSButton buttonWithTitle:registering
            ? (korean ? @"등록" : @"Register") : (korean ? @"코드 확인" : @"Show code")
            target:nil action:NULL];
        _confirmButton.frame = NSMakeRect(268, 17, 132, 32);
        [_view addSubview:_confirmButton];
        _cancelButton = [NSButton buttonWithTitle:korean ? @"취소" : @"Cancel" target:nil action:NULL];
        _cancelButton.frame = NSMakeRect(152, 17, 108, 32);
        [_view addSubview:_cancelButton];
        _alias.nextKeyView = _input ?: _confirmButton;
        _input.nextKeyView = _confirmButton;
        _confirmButton.nextKeyView = _cancelButton;
        _cancelButton.nextKeyView = _alias;
    } @catch (NSException *exception) {
        return nil;
    }
    return self;
}

- (void)configureField:(NSTextField *)field {
    field.delegate = self;
    field.automaticTextCompletionEnabled = NO;
    [field unregisterDraggedTypes];
    [_view addSubview:field];
}

- (void)controlTextDidBeginEditing:(NSNotification *)notification {
    @try {
        restrictEditor((NSTextView *)[notification.object currentEditor]);
    } @catch (NSException *exception) {
        [self clear];
    }
}

- (NSView *)view { return _view; }
- (NSButton *)confirmButton { return _confirmButton; }
- (NSButton *)cancelButton { return _cancelButton; }

- (BOOL)submitToken:(uint64_t)token completion:(void (^)(BOOL success))completion {
    if (_pending || !completion) return NO;
    @try {
        NSString *alias = _alias.currentEditor.string ?: _alias.stringValue;
        NSString *input = _registering ? (_input.currentEditor.string ?: _input.stringValue) : nil;
        _pending = rete_otp_panel_current(token) &&
            reteOtpQueueSubmission(token, alias, input, completion);
        clearField(_alias);
        clearField(_input);
        if (_pending) {
            _confirmButton.enabled = _alias.enabled = NO;
            _input.enabled = NO;
            _status.stringValue = _korean ? @"처리 중…" : @"Working…";
            return YES;
        }
        [self showFailure];
    } @catch (NSException *exception) {
        [self clear];
    }
    return NO;
}

- (void)showFailure {
    _status.stringValue = _korean ? @"OTP 작업에 실패했습니다." : @"OTP operation failed.";
}

- (void)showResultForToken:(uint64_t)token success:(BOOL)success {
    if (!_pending) return;
    _pending = NO;
    uint8_t code[6] = {0};
    @try {
        clearField(_alias);
        clearField(_input);
        if (!success || !rete_otp_panel_current(token)) {
            [self showFailure];
            _confirmButton.enabled = _alias.enabled = YES;
            _input.enabled = YES;
        } else if (_registering) {
            _status.stringValue = _korean ? @"등록했습니다." : @"Registered.";
        } else if (rete_otp_panel_take(token, code, sizeof(code)) == 1) {
            NSString *digits = [[NSString alloc] initWithBytes:code length:sizeof(code)
                                                      encoding:NSASCIIStringEncoding];
            _status.displayToken = token;
            _status.stringValue = digits && rete_otp_panel_current(token) ? digits : @"";
            if (!rete_otp_panel_current(token)) [self clear];
        } else {
            [self showFailure];
        }
    } @catch (NSException *exception) {
        [self clear];
    } @finally {
        memset_s(code, sizeof(code), 0, sizeof(code));
    }
}

- (void)clear {
    _pending = NO;
    @try { clearField(_alias); } @catch (NSException *exception) {}
    @try { clearField(_input); } @catch (NSException *exception) {}
    @try { _status.stringValue = @""; _status.displayToken = 0; } @catch (NSException *exception) {}
}
@end
