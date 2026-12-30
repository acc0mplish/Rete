#import <Foundation/Foundation.h>
#import <LocalAuthentication/LocalAuthentication.h>
#import <Security/Security.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static OSStatus fixtureAdd(CFDictionaryRef attributes, CFTypeRef *result);
static OSStatus fixtureCopyMatching(CFDictionaryRef query, CFTypeRef *result);

#define SecItemAdd fixtureAdd
#define SecItemCopyMatching fixtureCopyMatching
#include "../../src-tauri/src/totp_store.m"
#undef SecItemAdd
#undef SecItemCopyMatching

#define KEY(name) ((__bridge NSString *)kSec##name)
#define CHECK(condition) do { \
    if (!(condition)) { \
        fprintf(stderr, "OTP contract assertion failed at line %d\n", __LINE__); \
        exit(EXIT_FAILURE); \
    } \
} while (0)

static const unsigned char profile[16] = {0xab, 0x01};
static const unsigned char zeroProfile[16] = {0};
static unsigned char fakeSecret[65];
static unsigned char output[65];
static NSString *const expectedAccount = @"ab010000000000000000000000000000";
static NSString *const expectedService = @"app.rete.managed.otp.v1";
static OSStatus responseStatus;
static id responseItem;
static BOOL throwException;
static size_t expectedAddLength;
static unsigned int addCalls;
static unsigned int readCalls;

static void checkQuery(NSDictionary *query, NSUInteger count) {
    CHECK(query.count == count);
    CHECK([query[KEY(Class)] isEqual:KEY(ClassGenericPassword)]);
    CHECK([query[KEY(AttrService)] isEqual:expectedService]);
    CHECK([query[KEY(AttrAccount)] isEqual:expectedAccount]);
    CHECK(query[KEY(UseDataProtectionKeychain)] == (__bridge id)kCFBooleanTrue);
    CHECK(query[KEY(AttrSynchronizable)] == (__bridge id)kCFBooleanFalse);
    CHECK([query[KEY(AttrAccessible)] isEqual:KEY(AttrAccessibleWhenUnlockedThisDeviceOnly)]);
    LAContext *context = query[KEY(UseAuthenticationContext)];
    CHECK([context isKindOfClass:[LAContext class]]);
    CHECK(context.interactionNotAllowed);
}

static OSStatus fixtureAdd(CFDictionaryRef attributes, CFTypeRef *result) {
    addCalls++;
    NSDictionary *query = (__bridge NSDictionary *)attributes;
    checkQuery(query, 8);
    CHECK(result == NULL);
    NSData *data = query[KEY(ValueData)];
    CHECK([data isKindOfClass:[NSData class]]);
    CHECK(data.length == expectedAddLength);
    CHECK(memcmp(data.bytes, fakeSecret, expectedAddLength) == 0);
    if (throwException) {
        @throw [NSException exceptionWithName:@"FixtureException" reason:nil userInfo:nil];
    }
    return responseStatus;
}

static OSStatus fixtureCopyMatching(CFDictionaryRef attributes, CFTypeRef *result) {
    readCalls++;
    NSDictionary *query = (__bridge NSDictionary *)attributes;
    checkQuery(query, 10);
    CHECK([query[KEY(MatchLimit)] isEqual:KEY(MatchLimitOne)]);
    CHECK(query[KEY(ReturnAttributes)] == (__bridge id)kCFBooleanTrue);
    CHECK(query[KEY(ReturnData)] == (__bridge id)kCFBooleanTrue);
    CHECK(result && *result == NULL);
    if (throwException) {
        @throw [NSException exceptionWithName:@"FixtureException" reason:nil userInfo:nil];
    }
    *result = CFBridgingRetain(responseItem);
    return responseStatus;
}

static NSMutableDictionary *itemWithLength(size_t length) {
    return [@{
        KEY(AttrAccount): expectedAccount,
        KEY(AttrService): expectedService,
        KEY(AttrAccessible): KEY(AttrAccessibleWhenUnlockedThisDeviceOnly),
        KEY(AttrSynchronizable): @NO,
        KEY(ValueData): [NSData dataWithBytes:fakeSecret length:length],
    } mutableCopy];
}

static void checkRead(const unsigned char *input, size_t capacity, size_t expected, BOOL callsStub) {
    unsigned int before = readCalls;
    memset(output, 0x5a, sizeof(output));
    CHECK(rete_otp_read(input, output, capacity) == (int)expected);
    CHECK(readCalls == before + (callsStub ? 1 : 0));
    CHECK(memcmp(output, fakeSecret, expected) == 0);
    size_t cleared = capacity < 64 ? capacity : 64;
    for (size_t index = expected; index < sizeof(output); index++) {
        CHECK(output[index] == (index < cleared ? 0 : 0x5a));
    }
}

static void checkAddCases(void) {
    CHECK(rete_otp_add(NULL, fakeSecret, 20) == 0);
    CHECK(rete_otp_add(zeroProfile, fakeSecret, 20) == 0);
    CHECK(rete_otp_add(profile, NULL, 20) == 0);
    CHECK(rete_otp_add(profile, fakeSecret, 19) == 0);
    CHECK(rete_otp_add(profile, fakeSecret, 65) == 0);
    CHECK(addCalls == 0);

    expectedAddLength = 20;
    CHECK(rete_otp_add(profile, fakeSecret, 20) == 1);
    expectedAddLength = 64;
    CHECK(rete_otp_add(profile, fakeSecret, 64) == 1);
    const OSStatus errors[] = {
        errSecDuplicateItem, errSecInteractionNotAllowed, errSecAuthFailed, errSecUserCanceled,
    };
    for (size_t index = 0; index < sizeof(errors) / sizeof(errors[0]); index++) {
        responseStatus = errors[index];
        CHECK(rete_otp_add(profile, fakeSecret, 64) == 0);
    }
    responseStatus = errSecSuccess;
    throwException = YES;
    CHECK(rete_otp_add(profile, fakeSecret, 64) == 0);
    throwException = NO;
    CHECK(addCalls == 7);
}

static void checkReadCases(void) {
    const size_t invalidCapacities[] = {0, 19, 63, 65, SIZE_MAX};
    for (size_t index = 0; index < sizeof(invalidCapacities) / sizeof(invalidCapacities[0]); index++) {
        checkRead(profile, invalidCapacities[index], 0, NO);
    }
    CHECK(rete_otp_read(profile, NULL, 64) == 0);
    CHECK(readCalls == 0);
    checkRead(NULL, 64, 0, NO);
    checkRead(zeroProfile, 64, 0, NO);

    responseItem = itemWithLength(20);
    checkRead(profile, 64, 20, YES);
    responseItem = itemWithLength(64);
    checkRead(profile, 64, 64, YES);
    const OSStatus errors[] = {
        errSecItemNotFound, errSecInteractionNotAllowed, errSecAuthFailed, errSecUserCanceled,
    };
    for (size_t index = 0; index < sizeof(errors) / sizeof(errors[0]); index++) {
        responseStatus = errors[index];
        checkRead(profile, 64, 0, YES);
    }
    responseStatus = errSecSuccess;
    throwException = YES;
    checkRead(profile, 64, 0, YES);
    throwException = NO;

    responseItem = nil;
    checkRead(profile, 64, 0, YES);
    responseItem = @"invalid response";
    checkRead(profile, 64, 0, YES);
    responseItem = itemWithLength(19);
    checkRead(profile, 64, 0, YES);
    responseItem = itemWithLength(65);
    checkRead(profile, 64, 0, YES);

    NSDictionary *wrongValues = @{
        KEY(AttrAccount): @"different account",
        KEY(AttrService): @"different service",
        KEY(AttrAccessible): KEY(AttrAccessibleAfterFirstUnlockThisDeviceOnly),
        KEY(AttrSynchronizable): @YES,
        KEY(ValueData): @"invalid data",
    };
    for (NSString *key in wrongValues) {
        NSMutableDictionary *item = itemWithLength(20);
        responseItem = item;
        item[key] = wrongValues[key];
        checkRead(profile, 64, 0, YES);
        [item removeObjectForKey:key];
        checkRead(profile, 64, 0, YES);
    }
    NSMutableDictionary *item = itemWithLength(20);
    item[KEY(AttrSynchronizable)] = @0;
    responseItem = item;
    checkRead(profile, 64, 0, YES);
    responseItem = nil;
}

int main(void) {
    @autoreleasepool {
        for (size_t index = 0; index < sizeof(fakeSecret); index++) {
            fakeSecret[index] = (unsigned char)(0xa0 + index);
        }
        checkAddCases();
        checkReadCases();
    }
    return EXIT_SUCCESS;
}
