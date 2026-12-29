#import <AppKit/AppKit.h>
#import "otp_panel.h"
#include <stdlib.h>
#include <string.h>

typedef struct {
    size_t aliasLength;
    size_t inputLength;
    uint8_t alias[48];
    uint8_t input[2048];
} ReteOtpSubmission;

static BOOL copyAscii(NSString *value, uint8_t *out, size_t capacity, size_t *length) {
    NSUInteger count = value.length;
    if (count == 0 || count > capacity) return NO;
    NSUInteger used = 0;
    NSRange remaining = NSMakeRange(0, 0);
    BOOL converted = [value getBytes:out maxLength:capacity usedLength:&used
                            encoding:NSASCIIStringEncoding options:0
                               range:NSMakeRange(0, count) remainingRange:&remaining];
    *length = used;
    return converted && remaining.length == 0 && used == count;
}

static BOOL validAlias(const ReteOtpSubmission *work) {
    for (size_t i = 0; i < work->aliasLength; i++) {
        uint8_t c = work->alias[i];
        if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
              (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-')) return NO;
    }
    return YES;
}

static void destroySubmission(ReteOtpSubmission *work) {
    memset_s(work, sizeof(*work), 0, sizeof(*work));
    free(work);
}

static void completeOnMain(void (^completion)(BOOL), BOOL success) {
    dispatch_async(dispatch_get_main_queue(), ^{
        @try {
            completion(success);
        } @catch (NSException *exception) {
            // Never surface exception details from a sensitive UI path.
        }
    });
}

BOOL reteOtpQueueSubmission(uint64_t token, NSString *alias, NSString *input,
                            void (^completion)(BOOL)) {
    ReteOtpSubmission *work = calloc(1, sizeof(*work));
    if (!work) return NO;
    BOOL queued = NO;
    @try {
        if (!copyAscii(alias, work->alias, sizeof(work->alias), &work->aliasLength) ||
            !validAlias(work) ||
            (input && !copyAscii(input, work->input, sizeof(work->input), &work->inputLength))) {
            return NO;
        }
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            BOOL success = NO;
            @try {
                success = rete_otp_panel_submit(token, work->alias, work->aliasLength,
                                                work->input, work->inputLength) == 1;
            } @catch (NSException *exception) {
                success = NO;
            } @finally {
                destroySubmission(work);
            }
            completeOnMain(completion, success);
        });
        queued = YES;
    } @catch (NSException *exception) {
        return NO;
    } @finally {
        if (!queued) destroySubmission(work);
    }
    return YES;
}
