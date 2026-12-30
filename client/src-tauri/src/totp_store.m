#import <Foundation/Foundation.h>
#import <LocalAuthentication/LocalAuthentication.h>
#import <Security/Security.h>
#include <string.h>

static NSString *const otpService = @"app.rete.managed.otp.v1";

static NSString *otpAccount(const unsigned char *profile) {
    if (profile == NULL) {
        return nil;
    }

    static const char hex[] = "0123456789abcdef";
    char accountBytes[32];
    unsigned char profileBits = 0;
    for (size_t i = 0; i < 16; i++) {
        unsigned char byte = profile[i];
        profileBits |= byte;
        accountBytes[2 * i] = hex[byte >> 4];
        accountBytes[2 * i + 1] = hex[byte & 0x0f];
    }
    if (profileBits == 0) {
        return nil;
    }
    return [[NSString alloc] initWithBytes:accountBytes
                                   length:sizeof(accountBytes)
                                 encoding:NSASCIIStringEncoding];
}

static int addItem(const unsigned char *profile, const unsigned char *secret, size_t len) {
    if (profile == NULL || secret == NULL || len < 20 || len > 64) {
        return 0;
    }

    @autoreleasepool {
        NSString *account = otpAccount(profile);
        if (account == nil) {
            return 0;
        }
        // The caller keeps the secret valid through this synchronous call.
        NSData *data = [[NSData alloc] initWithBytesNoCopy:(void *)secret
                                                   length:len
                                             freeWhenDone:NO];
        LAContext *context = [[LAContext alloc] init];
        if (data == nil || context == nil) {
            return 0;
        }
        context.interactionNotAllowed = YES;

        NSDictionary *attributes = @{
            (__bridge NSString *)kSecClass: (__bridge NSString *)kSecClassGenericPassword,
            (__bridge NSString *)kSecAttrService: otpService,
            (__bridge NSString *)kSecAttrAccount: account,
            (__bridge NSString *)kSecUseDataProtectionKeychain: @YES,
            (__bridge NSString *)kSecAttrSynchronizable: @NO,
            (__bridge NSString *)kSecAttrAccessible:
                (__bridge NSString *)kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
            (__bridge NSString *)kSecUseAuthenticationContext: context,
            (__bridge NSString *)kSecValueData: data,
        };
        return SecItemAdd((__bridge CFDictionaryRef)attributes, NULL) == errSecSuccess;
    }
}

static BOOL isNonSynchronizable(id value) {
    if (value == nil) return NO;
    CFTypeRef attribute = (__bridge CFTypeRef)value;
    CFTypeID type = CFGetTypeID(attribute);
    if (type == CFBooleanGetTypeID()) return attribute == kCFBooleanFalse;
    if (type != CFNumberGetTypeID()) return NO;

    // Keychain can return an integral zero for a query scoped to @NO.
    CFNumberRef number = (__bridge CFNumberRef)value;
    int64_t integer = 0;
    return !CFNumberIsFloatType(number) &&
           CFNumberGetValue(number, kCFNumberSInt64Type, &integer) && integer == 0 &&
           CFNumberCompare(number, (__bridge CFNumberRef)@0, NULL) == kCFCompareEqualTo;
}

static int readItem(const unsigned char *profile, unsigned char *out, size_t capacity) {
    @autoreleasepool {
        NSString *account = otpAccount(profile);
        if (account == nil) {
            return 0;
        }
        LAContext *context = [[LAContext alloc] init];
        if (context == nil) {
            return 0;
        }
        context.interactionNotAllowed = YES;

        NSString *accessibility = (__bridge NSString *)kSecAttrAccessibleWhenUnlockedThisDeviceOnly;
        NSDictionary *query = @{
            (__bridge NSString *)kSecClass: (__bridge NSString *)kSecClassGenericPassword,
            (__bridge NSString *)kSecAttrService: otpService,
            (__bridge NSString *)kSecAttrAccount: account,
            (__bridge NSString *)kSecUseDataProtectionKeychain: @YES,
            (__bridge NSString *)kSecAttrSynchronizable: @NO,
            (__bridge NSString *)kSecAttrAccessible: accessibility,
            (__bridge NSString *)kSecUseAuthenticationContext: context,
            (__bridge NSString *)kSecMatchLimit: (__bridge NSString *)kSecMatchLimitOne,
            (__bridge NSString *)kSecReturnAttributes: @YES,
            (__bridge NSString *)kSecReturnData: @YES,
        };

        CFTypeRef result = NULL;
        OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &result);
        id item = CFBridgingRelease(result);
        if (status != errSecSuccess || ![item isKindOfClass:[NSDictionary class]]) {
            return 0;
        }

        NSDictionary *attributes = item;
        if (![account isEqual:attributes[(__bridge NSString *)kSecAttrAccount]] ||
            ![otpService isEqual:attributes[(__bridge NSString *)kSecAttrService]] ||
            ![accessibility isEqual:attributes[(__bridge NSString *)kSecAttrAccessible]] ||
            !isNonSynchronizable(attributes[(__bridge NSString *)kSecAttrSynchronizable])) {
            return 0;
        }

        NSData *data = attributes[(__bridge NSString *)kSecValueData];
        if (![data isKindOfClass:[NSData class]]) {
            return 0;
        }
        NSUInteger length = data.length;
        if (length < 20 || length > capacity) {
            return 0;
        }
        memcpy(out, data.bytes, length);
        return (int)length;
    }
}

int rete_otp_add(const unsigned char *profile, const unsigned char *secret, size_t len) {
    @try {
        return addItem(profile, secret, len);
    } @catch (...) {
        return 0;
    }
}

int rete_otp_read(const unsigned char *profile, unsigned char *out, size_t capacity) {
    if (!out) return 0;
    // The ABI borrows at most the fixed 64-byte result slot.
    size_t size = capacity < 64 ? capacity : 64;
    if (size) memset_s(out, size, 0, size);
    if (capacity != 64) return 0;

    @try {
        return readItem(profile, out, capacity);
    } @catch (...) {
        // Pool teardown can throw after the copy.
        memset_s(out, capacity, 0, capacity);
        return 0;
    }
}
