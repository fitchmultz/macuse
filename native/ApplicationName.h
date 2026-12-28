#import <AppKit/NSWorkspace.h>
#import <Foundation/NSException.h>

static inline NSString * _Nullable MacuseApplicationPath(
    NSWorkspace * _Nonnull workspace, NSString * _Nonnull name) {
  @autoreleasepool {
    @try {
      // QX-011: The replacement takes bundle IDs, not registered names or aliases.
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
      return [workspace fullPathForApplication:name];
#pragma clang diagnostic pop
    } @catch (NSException *) {
      return nil;
    }
  }
}
