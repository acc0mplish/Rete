#import <LocalAuthentication/LocalAuthentication.h>
#import <dispatch/dispatch.h>

int rete_verify_device_owner(void) {
    @autoreleasepool {
        if ([NSThread isMainThread]) {
            return 0;
        }

        LAContext *context = [[LAContext alloc] init];
        LAPolicy policy = LAPolicyDeviceOwnerAuthentication;
        if (![context canEvaluatePolicy:policy error:NULL]) {
            [context invalidate];
            return 0;
        }

        dispatch_semaphore_t completed = dispatch_semaphore_create(0);
        __block BOOL verified = NO;
        [context evaluatePolicy:policy
                localizedReason:@"Unlock the Rete console"
                          reply:^(BOOL success, NSError *error) {
            verified = success && error == nil;
            dispatch_semaphore_signal(completed);
        }];

        // ARC keeps the captured state alive even if the reply arrives after timeout.
        BOOL success = dispatch_semaphore_wait(
            completed, dispatch_time(DISPATCH_TIME_NOW, 60 * NSEC_PER_SEC)
        ) == 0 && verified;
        [context invalidate];
        return success ? 1 : 0;
    }
}
