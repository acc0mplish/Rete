#import <LocalAuthentication/LocalAuthentication.h>
#import <dispatch/dispatch.h>
#include <stdint.h>

typedef uint64_t (*ReteOwnerClock)(void);

// The reply may outlive both the worker and its context after timeout.
@interface ReteOwnerReply : NSObject
@property(nonatomic, strong) dispatch_semaphore_t completed;
@property(nonatomic) uint64_t tick;
@end
@implementation ReteOwnerReply
@end

@interface ReteOwnerTicket : NSObject
@property(nonatomic, strong) LAContext *context;
@property(nonatomic, strong) ReteOwnerReply *result;
@end
@implementation ReteOwnerTicket
@end

void *rete_owner_prepare(void) {
    @autoreleasepool {
        if ([NSThread isMainThread]) {
            return NULL;
        }
        ReteOwnerTicket *ticket = [ReteOwnerTicket new];
        ticket.context = [LAContext new];
        if (![ticket.context canEvaluatePolicy:LAPolicyDeviceOwnerAuthentication error:NULL]) {
            [ticket.context invalidate];
            return NULL;
        }
        ticket.result = [ReteOwnerReply new];
        ticket.result.completed = dispatch_semaphore_create(0);
        if (!ticket.result.completed) {
            [ticket.context invalidate];
            return NULL;
        }
        return (__bridge_retained void *)ticket;
    }
}

void rete_owner_start(void *opaque, ReteOwnerClock clock) {
    @autoreleasepool {
        ReteOwnerTicket *ticket = (__bridge ReteOwnerTicket *)opaque;
        ReteOwnerReply *result = ticket.result;
        [ticket.context evaluatePolicy:LAPolicyDeviceOwnerAuthentication
                       localizedReason:@"Unlock the Rete console"
                                 reply:^(BOOL success, NSError *error) {
            // Zero means denial. Plain app lock only needs a success flag.
            result.tick = success && error == nil ? (clock ? clock() : 1) : 0;
            dispatch_semaphore_signal(result.completed);
        }];
    }
}

uint64_t rete_owner_wait(void *opaque) {
    @autoreleasepool {
        ReteOwnerTicket *ticket = (__bridge ReteOwnerTicket *)opaque;
        ReteOwnerReply *result = ticket.result;
        return dispatch_semaphore_wait(
            result.completed, dispatch_time(DISPATCH_TIME_NOW, 60 * NSEC_PER_SEC)
        ) == 0 ? result.tick : 0;
    }
}

void rete_owner_release(void *opaque) {
    @autoreleasepool {
        ReteOwnerTicket *ticket = (__bridge_transfer ReteOwnerTicket *)opaque;
        [ticket.context invalidate];
    }
}

int rete_verify_device_owner(void) {
    void *ticket = rete_owner_prepare();
    if (!ticket) {
        return 0;
    }
    rete_owner_start(ticket, NULL);
    int verified = rete_owner_wait(ticket) != 0;
    rete_owner_release(ticket);
    return verified;
}
