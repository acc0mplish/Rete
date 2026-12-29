#import <Foundation/Foundation.h>
#import <LocalAuthentication/LocalAuthentication.h>
#import <Security/Security.h>

int rete_otp_add(const unsigned char *profile, const unsigned char *secret, size_t len) {
    if (profile == NULL || secret == NULL || len < 20 || len > 64) {
        return 0;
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
        return 0;
    }

    @autoreleasepool {
        NSString *account = [[NSString alloc] initWithBytes:accountBytes
                                                    length:sizeof(accountBytes)
                                                  encoding:NSASCIIStringEncoding];
        // The caller keeps the secret valid through this synchronous call.
        NSData *data = [[NSData alloc] initWithBytesNoCopy:(void *)secret
                                                   length:len
                                             freeWhenDone:NO];
        LAContext *context = [[LAContext alloc] init];
        if (account == nil || data == nil || context == nil) {
            return 0;
        }
        context.interactionNotAllowed = YES;

        NSDictionary *attributes = @{
            (__bridge NSString *)kSecClass: (__bridge NSString *)kSecClassGenericPassword,
            (__bridge NSString *)kSecAttrService: @"app.rete.managed.otp.v1",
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
