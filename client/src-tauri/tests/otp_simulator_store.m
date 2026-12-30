#import <TargetConditionals.h>

#if TARGET_OS_IOS && TARGET_OS_SIMULATOR && !TARGET_OS_MACCATALYST
#import <LocalAuthentication/LocalAuthentication.h>
#import <Security/Security.h>
#import <XCTest/XCTest.h>
#include <string.h>

extern int rete_otp_add(const unsigned char *profile, const unsigned char *secret, size_t len);
extern int rete_otp_read(const unsigned char *profile, unsigned char *out, size_t capacity);

#define SEC(key) ((__bridge NSString *)(key))
#define REQUIRE(condition, message) do { \
    if (!(condition)) { XCTFail(@"%@", (message)); return; } \
} while (0)

@interface ReteOtpSimulatorStoreTests : XCTestCase
@end

@implementation ReteOtpSimulatorStoreTests

- (void)testDisposableStore {
    REQUIRE([NSProcessInfo.processInfo.environment[@"RETE_DISPOSABLE_KEYCHAIN_TEST"]
        isEqualToString:@"1"], @"Disposable simulator opt-in is required.");

    unsigned char profile[16] = {0};
    unsigned char payload[65] = {0};
    unsigned char output[65] = {0};
    const unsigned char zeros[64] = {0};
    BOOL created = NO;
    NSDictionary *scope = nil;
    @try {
        OSStatus status = SecRandomCopyBytes(kSecRandomDefault, sizeof(profile), profile);
        REQUIRE(status == errSecSuccess,
            ([NSString stringWithFormat:@"Synthetic account generation failed (OSStatus %d).", (int)status]));
        REQUIRE(memcmp(profile, zeros, sizeof(profile)) != 0, @"Synthetic account was invalid.");
        status = SecRandomCopyBytes(kSecRandomDefault, sizeof(payload), payload);
        REQUIRE(status == errSecSuccess,
            ([NSString stringWithFormat:@"Synthetic payload generation failed (OSStatus %d).", (int)status]));

        NSMutableString *account = [NSMutableString stringWithCapacity:32];
        for (size_t index = 0; index < sizeof(profile); index++) {
            [account appendFormat:@"%02x", (unsigned int)profile[index]];
        }
        NSString *service = @"app.rete.managed.otp.v1";
        LAContext *context = [[LAContext alloc] init];
        context.interactionNotAllowed = YES;
        scope = @{
            SEC(kSecClass): SEC(kSecClassGenericPassword),
            SEC(kSecAttrService): service,
            SEC(kSecAttrAccount): account,
            SEC(kSecAttrSynchronizable): @NO,
            SEC(kSecUseDataProtectionKeychain): @YES,
            SEC(kSecUseAuthenticationContext): context,
        };
        NSMutableDictionary *query = [scope mutableCopy];
        query[SEC(kSecAttrSynchronizable)] = SEC(kSecAttrSynchronizableAny);
        query[SEC(kSecMatchLimit)] = SEC(kSecMatchLimitOne);
        status = SecItemCopyMatching((__bridge CFDictionaryRef)query, NULL);
        REQUIRE(status == errSecItemNotFound,
            ([NSString stringWithFormat:@"Synthetic account did not start empty (OSStatus %d).", (int)status]));
        created = rete_otp_add(profile, payload, sizeof(payload)) == 1;
        REQUIRE(!created, @"Oversized add succeeded.");
        status = SecItemCopyMatching((__bridge CFDictionaryRef)query, NULL);
        REQUIRE(status == errSecItemNotFound,
            ([NSString stringWithFormat:@"Absence after oversized add was not confirmed (OSStatus %d).", (int)status]));

        created = rete_otp_add(profile, payload, 64) == 1;
        REQUIRE(created, @"Synthetic add failed.");
        payload[0] ^= 1;
        int duplicate = rete_otp_add(profile, payload, 64);
        payload[0] ^= 1;
        REQUIRE(duplicate == 0, @"Duplicate add succeeded.");

        CFTypeRef result = NULL;
        NSMutableDictionary *inspection = [query mutableCopy];
        inspection[SEC(kSecAttrSynchronizable)] = @NO;
        inspection[SEC(kSecReturnAttributes)] = @YES;
        status = SecItemCopyMatching((__bridge CFDictionaryRef)inspection, &result);
        id attributes = CFBridgingRelease(result);
        NSMutableDictionary *syncQuery = [query mutableCopy];
        syncQuery[SEC(kSecAttrSynchronizable)] = @YES;
        OSStatus syncStatus = SecItemCopyMatching((__bridge CFDictionaryRef)syncQuery, NULL);
        REQUIRE(syncStatus == errSecItemNotFound,
            ([NSString stringWithFormat:@"Synchronizable absence unconfirmed (OSStatus %d).", (int)syncStatus]));
        REQUIRE(status == errSecSuccess && [attributes isKindOfClass:[NSDictionary class]],
            ([NSString stringWithFormat:@"Synthetic item attributes unavailable (OSStatus %d).", (int)status]));
        REQUIRE([account isEqual:attributes[SEC(kSecAttrAccount)]], @"Account mismatch.");
        REQUIRE([service isEqual:attributes[SEC(kSecAttrService)]], @"Service mismatch.");
        REQUIRE([SEC(kSecAttrAccessibleWhenUnlockedThisDeviceOnly)
            isEqual:attributes[SEC(kSecAttrAccessible)]], @"Device-only protection mismatch.");

        id sync = attributes[SEC(kSecAttrSynchronizable)];
        CFTypeID type = sync ? CFGetTypeID((__bridge CFTypeRef)sync) : 0;
        BOOL isBoolean = type == CFBooleanGetTypeID();
        BOOL isNumber = type == CFNumberGetTypeID();
        NSString *diagnostic = [NSString stringWithFormat:
            @"CFType=%lu absent=%d CFBoolean=%d CFNumber=%d",
            (unsigned long)type, (int)(sync == nil), (int)isBoolean, (int)isNumber];
        REQUIRE(sync != nil, [@"Synchronizable metadata missing. " stringByAppendingString:diagnostic]);
        if (isBoolean) {
            REQUIRE(sync == (__bridge id)kCFBooleanFalse, @"Synchronizable Boolean was true.");
        } else {
            REQUIRE(isNumber && ![sync isKindOfClass:[NSDecimalNumber class]],
                [@"Synchronizable type mismatch. " stringByAppendingString:diagnostic]);
            CFNumberRef number = (__bridge CFNumberRef)sync;
            REQUIRE(!CFNumberIsFloatType(number), @"Synchronizable number was floating point.");
            REQUIRE(CFNumberCompare(number, (__bridge CFNumberRef)@0, NULL) == kCFCompareEqualTo,
                @"Synchronizable integer was nonzero.");
            SInt64 value = -1;
            REQUIRE(CFNumberGetValue(number, kCFNumberSInt64Type, &value) && value == 0,
                @"Synchronizable integer did not convert losslessly to zero.");
        }

        memset(output, 0xcc, sizeof(output));
        REQUIRE(rete_otp_read(profile, output, 63) == 0 &&
            memcmp(output, zeros, 63) == 0 && output[63] == 0xcc && output[64] == 0xcc,
            @"Short read buffer was not rejected and cleared within bounds.");
        memset(output, 0xcc, sizeof(output));
        REQUIRE(rete_otp_read(profile, output, sizeof(output)) == 0 &&
            memcmp(output, zeros, sizeof(zeros)) == 0 && output[64] == 0xcc,
            @"Oversized read buffer was not rejected and cleared within bounds.");
        REQUIRE(rete_otp_read(profile, output, 64) == 64 &&
            memcmp(output, payload, 64) == 0 && output[64] == 0xcc,
            [@"Product readback failed payload or bounds check. " stringByAppendingString:diagnostic]);
    } @catch (...) {
        XCTFail(@"Unexpected simulator fixture exception.");
    } @finally {
        memset_s(output, sizeof(output), 0, sizeof(output));
        memset_s(payload, sizeof(payload), 0, sizeof(payload));
        memset_s(profile, sizeof(profile), 0, sizeof(profile));
        if (created) {
            @try {
                OSStatus deleted = SecItemDelete((__bridge CFDictionaryRef)scope);
                OSStatus remaining = SecItemCopyMatching((__bridge CFDictionaryRef)scope, NULL);
                if (deleted != errSecSuccess || remaining != errSecItemNotFound) {
                    XCTFail(@"Scoped simulator cleanup failed (delete OSStatus %d, lookup OSStatus %d).",
                        (int)deleted, (int)remaining);
                }
            } @catch (...) {
                XCTFail(@"Unexpected simulator cleanup exception.");
            }
        }
    }
}

@end
#else
#error "This XCTest fixture can only build for the iOS Simulator."
#endif
