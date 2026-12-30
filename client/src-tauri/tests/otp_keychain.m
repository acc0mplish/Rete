#import <Foundation/Foundation.h>
#import <LocalAuthentication/LocalAuthentication.h>
#import <Security/Security.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define SEC(key) ((__bridge NSString *)(key))
#define CHECK(condition) do { \
    if (!(condition)) { \
        fprintf(stderr, "OTP Keychain fixture failed at line %d\n", __LINE__); \
        exit(EXIT_FAILURE); \
    } \
} while (0)

static const unsigned char profile[16] = {0xab, 0x01, [15] = 0xfe};
static unsigned char payload[65];
static NSDictionary *reply;
static OSStatus readStatus;
static unsigned readCalls;
static unsigned addCalls;
static BOOL injectException;

static void maybeThrow(void) {
    if (injectException) {
        @throw [NSException exceptionWithName:@"FixtureException" reason:nil userInfo:nil];
    }
}

static void checkScope(NSDictionary *query) {
    CHECK([query[SEC(kSecClass)] isEqual:SEC(kSecClassGenericPassword)]);
    CHECK([query[SEC(kSecAttrService)] isEqual:@"app.rete.managed.otp.v1"]);
    CHECK([query[SEC(kSecAttrAccount)] isEqual:@"ab0100000000000000000000000000fe"]);
    CHECK(query[SEC(kSecUseDataProtectionKeychain)] == (__bridge id)kCFBooleanTrue);

    LAContext *context = query[SEC(kSecUseAuthenticationContext)];
    CHECK([context isKindOfClass:[LAContext class]] && context.interactionNotAllowed);
}

static OSStatus fixtureCopyMatching(CFDictionaryRef attributes, CFTypeRef *result) {
    readCalls++;
    NSDictionary *query = (__bridge NSDictionary *)attributes;
    checkScope(query);
    CHECK(query[SEC(kSecAttrSynchronizable)] == (__bridge id)kCFBooleanFalse);
    CHECK([query[SEC(kSecAttrAccessible)]
        isEqual:SEC(kSecAttrAccessibleWhenUnlockedThisDeviceOnly)]);
    maybeThrow();
    CHECK([query[SEC(kSecMatchLimit)] isEqual:SEC(kSecMatchLimitOne)]);
    CHECK(query[SEC(kSecReturnAttributes)] == (__bridge id)kCFBooleanTrue);
    CHECK(query[SEC(kSecReturnData)] == (__bridge id)kCFBooleanTrue);
    CHECK(query[SEC(kSecValueData)] == nil);
    CHECK(result != NULL);
    *result = reply == nil ? NULL : CFBridgingRetain(reply);
    return readStatus;
}

static OSStatus fixtureAdd(CFDictionaryRef attributes, CFTypeRef *result) {
    addCalls++;
    NSDictionary *query = (__bridge NSDictionary *)attributes;
    checkScope(query);
    CHECK(query[SEC(kSecAttrSynchronizable)] == (__bridge id)kCFBooleanFalse);
    maybeThrow();
    CHECK([query[SEC(kSecAttrAccessible)]
        isEqual:SEC(kSecAttrAccessibleWhenUnlockedThisDeviceOnly)]);
    CHECK([query[SEC(kSecValueData)]
        isEqual:[NSData dataWithBytes:payload length:20]]);
    CHECK(result == NULL);
    return errSecSuccess;
}

#define SecItemCopyMatching fixtureCopyMatching
#define SecItemAdd fixtureAdd
#include "../src/totp_store.m"
#undef SecItemAdd
#undef SecItemCopyMatching

static NSDictionary *validReply(size_t length) {
    return @{
        SEC(kSecAttrService): @"app.rete.managed.otp.v1",
        SEC(kSecAttrAccount): @"ab0100000000000000000000000000fe",
        SEC(kSecAttrAccessible): SEC(kSecAttrAccessibleWhenUnlockedThisDeviceOnly),
        SEC(kSecAttrSynchronizable): @NO,
        SEC(kSecValueData): [NSData dataWithBytes:payload length:length],
    };
}

static void checkReadAt(const unsigned char *input, unsigned expectedCalls, int length, int line) {
    unsigned char output[64];
    unsigned previousReads = readCalls;
    unsigned previousAdds = addCalls;
    memset(output, 0xcc, sizeof(output));
    int actual = rete_otp_read(input, output, sizeof(output));
    if (actual != length) {
        fprintf(stderr, "OTP read at line %d expected %d bytes, got %d\n", line, length, actual);
        exit(EXIT_FAILURE);
    }
    CHECK(readCalls == previousReads + expectedCalls);
    CHECK(addCalls == previousAdds);
    for (size_t i = 0; i < sizeof(output); i++) {
        CHECK(output[i] == (i < (size_t)length ? payload[i] : 0));
    }
}

#define checkRead(input, calls, length) checkReadAt((input), (calls), (length), __LINE__)

static void checkInvalidAttributes(void) {
    NSDictionary *mismatches = @{
        SEC(kSecAttrService): @"fixture.wrong.service",
        SEC(kSecAttrAccount): @"00000000000000000000000000000000",
        SEC(kSecAttrAccessible): SEC(kSecAttrAccessibleAfterFirstUnlock),
        SEC(kSecValueData): @"fixture wrong data type",
    };
    for (NSString *key in mismatches) {
        NSMutableDictionary *changed = [validReply(20) mutableCopy];
        changed[key] = mismatches[key];
        reply = changed;
        checkRead(profile, 1, 0);

        [changed removeObjectForKey:key];
        checkRead(profile, 1, 0);
    }
}

static void checkSynchronizableReplies(void) {
    NSString *key = SEC(kSecAttrSynchronizable);
    NSMutableDictionary *item = [validReply(20) mutableCopy];
    reply = item;
    CHECK(item[key] == (__bridge id)kCFBooleanFalse);
    checkRead(profile, 1, 20);
    [item removeObjectForKey:key];
    checkRead(profile, 1, 0);
    for (id invalid in @[@YES, @0.0f, @0.0, @0.5, [NSDecimalNumber zero],
                         [NSDecimalNumber decimalNumberWithString:@"0.1"],
                         @"0", @"false", [NSNull null], @1, @2, @(-1), @(1LL << 32)]) {
        item[key] = invalid;
        checkRead(profile, 1, 0);
    }

    item[key] = @0;
    CHECK(CFGetTypeID((__bridge CFTypeRef)item[key]) == CFNumberGetTypeID());
    CFNumberRef number = (__bridge CFNumberRef)item[key];
    CHECK(!CFNumberIsFloatType(number));
    CHECK(CFNumberCompare(number, (__bridge CFNumberRef)@0, NULL) == kCFCompareEqualTo);
    SInt64 value = -1;
    CHECK(CFNumberGetValue(number, kCFNumberSInt64Type, &value) && value == 0);
    checkRead(profile, 1, 20);
}

static void checkInvalidArguments(void) {
    static const unsigned char zeroProfile[16];
    unsigned char output[65];
    unsigned previousReads = readCalls;
    checkRead(NULL, 0, 0);
    checkRead(zeroProfile, 0, 0);
    CHECK(rete_otp_read(profile, NULL, 64) == 0);
    CHECK(rete_otp_read(profile, output, 63) == 0);
    CHECK(rete_otp_read(profile, output, 65) == 0);
    CHECK(readCalls == previousReads);
    CHECK(addCalls == 0);
}

int main(void) {
    @autoreleasepool {
        for (size_t i = 0; i < sizeof(payload); i++) {
            payload[i] = (unsigned char)(i + 1);
        }
        readStatus = errSecSuccess;
        reply = validReply(20);
        checkInvalidArguments();
        checkRead(profile, 1, 20);
        reply = validReply(64);
        checkRead(profile, 1, 64);

        reply = validReply(19);
        checkRead(profile, 1, 0);
        reply = validReply(65);
        checkRead(profile, 1, 0);
        checkInvalidAttributes();
        reply = nil;
        checkRead(profile, 1, 0);
        readStatus = errSecItemNotFound;
        checkRead(profile, 1, 0);
        readStatus = errSecInteractionNotAllowed;
        checkRead(profile, 1, 0);

        unsigned previousReads = readCalls;
        CHECK(rete_otp_add(profile, payload, 20) == 1);
        CHECK(addCalls == 1);
        CHECK(readCalls == previousReads);

        readStatus = errSecSuccess;
        reply = validReply(20);
        injectException = YES;
        checkRead(profile, 1, 0);
        CHECK(rete_otp_add(profile, payload, 20) == 0);
        CHECK(addCalls == 2);
        injectException = NO;
        checkRead(profile, 1, 20);
        checkSynchronizableReplies();
    }
    return EXIT_SUCCESS;
}
