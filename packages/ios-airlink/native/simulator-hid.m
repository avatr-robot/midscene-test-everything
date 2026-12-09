#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <dlfcn.h>
#import <objc/message.h>
#import <objc/runtime.h>
#import <stdint.h>
#import <stdio.h>
#import <stdlib.h>

typedef void *(*IndigoMouseFn)(
    const CGPoint *point0,
    const CGPoint *point1,
    uint32_t target,
    uint64_t eventType,
    uint64_t edge,
    CGSize viewSize);
typedef void *(*IndigoKeyFn)(uint32_t keyCode, uint32_t eventType);
typedef void *(*IndigoButtonFn)(
    uint32_t eventSource,
    uint32_t eventType,
    uint32_t eventTarget);

static const uint32_t kDigitizerTarget = 0x32;
static const uint32_t kHardwareTarget = 0x33;
static const uint32_t kButtonHome = 0x0;
static const uint32_t kButtonLock = 0x1;
static const uint32_t kButtonDown = 0x1;
static const uint32_t kButtonUp = 0x2;
static const uint64_t kNSEventLeftMouseDown = 1;
static const uint64_t kNSEventLeftMouseUp = 2;
static const uint64_t kNSEventLeftMouseDragged = 6;

static void writeJSON(NSDictionary *payload) {
  NSError *error = nil;
  NSData *data = [NSJSONSerialization dataWithJSONObject:payload
                                                 options:0
                                                   error:&error];
  if (!data) return;
  fwrite(data.bytes, 1, data.length, stdout);
  fputc('\n', stdout);
  fflush(stdout);
}

static NSString *resolveDeveloperDir(NSString *explicitDir) {
  if (explicitDir.length > 0) return explicitDir;
  NSDictionary *env = NSProcessInfo.processInfo.environment;
  NSString *fromEnv = env[@"DEVELOPER_DIR"];
  if (fromEnv.length > 0) return fromEnv;

  NSTask *task = [[NSTask alloc] init];
  task.executableURL = [NSURL fileURLWithPath:@"/usr/bin/xcode-select"];
  task.arguments = @[ @"-p" ];
  NSPipe *pipe = [NSPipe pipe];
  task.standardOutput = pipe;
  task.standardError = [NSPipe pipe];
  NSError *error = nil;
  if ([task launchAndReturnError:&error]) {
    [task waitUntilExit];
    if (task.terminationStatus == 0) {
      NSData *out = [pipe.fileHandleForReading readDataToEndOfFile];
      NSString *dir = [[[NSString alloc] initWithData:out
                                             encoding:NSUTF8StringEncoding]
          stringByTrimmingCharactersInSet:NSCharacterSet
                                              .whitespaceAndNewlineCharacterSet];
      if (dir.length > 0) return dir;
    }
  }
  return @"/Applications/Xcode.app/Contents/Developer";
}

static void *loadFirstFramework(NSArray<NSString *> *paths, NSString **loaded) {
  for (NSString *path in paths) {
    if (![NSFileManager.defaultManager fileExistsAtPath:path]) continue;
    void *handle = dlopen(path.UTF8String, RTLD_NOW | RTLD_GLOBAL);
    if (handle) {
      if (loaded) *loaded = path;
      return handle;
    }
  }
  return NULL;
}

static NSError *sendIndigoMessage(
    id hidClient,
    void *message,
    dispatch_queue_t queue) {
  if (!message) return nil;
  dispatch_semaphore_t sem = dispatch_semaphore_create(0);
  __block NSError *sendError = nil;
  void (^completion)(NSError *) = ^(NSError *error) {
    sendError = error;
    dispatch_semaphore_signal(sem);
  };
  SEL sel = NSSelectorFromString(
      @"sendWithMessage:freeWhenDone:completionQueue:completion:");
  if ([hidClient respondsToSelector:sel]) {
    ((void (*)(id, SEL, void *, BOOL, dispatch_queue_t, id))objc_msgSend)(
        hidClient, sel, message, YES, queue, completion);
    dispatch_time_t timeout =
        dispatch_time(DISPATCH_TIME_NOW, (int64_t)(5 * NSEC_PER_SEC));
    if (dispatch_semaphore_wait(sem, timeout) != 0) {
      return [NSError
          errorWithDomain:@"MidsceneSimulatorHID"
                     code:1
                 userInfo:@{
                   NSLocalizedDescriptionKey : @"Timed out sending HID event"
                 }];
    }
    return sendError;
  }
  SEL fallbackSel = NSSelectorFromString(@"sendWithMessage:");
  if ([hidClient respondsToSelector:fallbackSel]) {
    ((void (*)(id, SEL, void *))objc_msgSend)(hidClient, fallbackSel, message);
    free(message);
    return nil;
  }
  free(message);
  return [NSError
      errorWithDomain:@"MidsceneSimulatorHID"
                 code:2
             userInfo:@{
               NSLocalizedDescriptionKey :
                   @"SimDeviceLegacyHIDClient has no supported send selector"
             }];
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    if (argc < 2) {
      fprintf(stderr, "Usage: simulator-hid <udid> [developer-dir]\n");
      return 2;
    }
    NSString *udidString = [NSString stringWithUTF8String:argv[1]];
    NSString *explicitDevDir =
        argc >= 3 ? [NSString stringWithUTF8String:argv[2]] : nil;
    NSString *devDir = resolveDeveloperDir(explicitDevDir);
    NSString *xcodeContents = [devDir stringByDeletingLastPathComponent];

    NSString *coreSimPath = nil;
    void *coreSim = loadFirstFramework(
        @[
          @"/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator",
          [devDir stringByAppendingPathComponent:
                      @"Library/PrivateFrameworks/CoreSimulator.framework/CoreSimulator"],
        ],
        &coreSimPath);
    if (!coreSim) {
      fprintf(stderr, "Failed to load CoreSimulator.framework\n");
      return 1;
    }

    NSString *simKitPath = nil;
    void *simKit = loadFirstFramework(
        @[
          [xcodeContents
              stringByAppendingPathComponent:
                  @"SharedFrameworks/SimulatorKit.framework/SimulatorKit"],
          [devDir stringByAppendingPathComponent:
                      @"Library/PrivateFrameworks/SimulatorKit.framework/SimulatorKit"],
          @"/Applications/Xcode.app/Contents/SharedFrameworks/SimulatorKit.framework/SimulatorKit",
        ],
        &simKitPath);
    if (!simKit) {
      fprintf(stderr,
              "Failed to load SimulatorKit.framework (Xcode.app required)\n");
      return 1;
    }

    IndigoMouseFn mouseFn =
        (IndigoMouseFn)dlsym(simKit, "IndigoHIDMessageForMouseNSEvent");
    IndigoKeyFn keyFn =
        (IndigoKeyFn)dlsym(simKit, "IndigoHIDMessageForKeyboardArbitrary");
    IndigoButtonFn buttonFn =
        (IndigoButtonFn)dlsym(simKit, "IndigoHIDMessageForButton");
    if (!mouseFn || !keyFn || !buttonFn) {
      fprintf(stderr, "Missing IndigoHID symbols in SimulatorKit\n");
      return 1;
    }

    Class contextClass = NSClassFromString(@"SimServiceContext");
    Class hidClientClass =
        NSClassFromString(@"SimDeviceLegacyHIDClient")
            ?: NSClassFromString(@"SimulatorKit.SimDeviceLegacyHIDClient")
            ?: NSClassFromString(@"_TtC12SimulatorKit24SimDeviceLegacyHIDClient");
    if (!contextClass || !hidClientClass) {
      fprintf(stderr, "Missing CoreSimulator/SimulatorKit classes\n");
      return 1;
    }

    NSError *error = nil;
    SEL sharedCtxSel =
        NSSelectorFromString(@"sharedServiceContextForDeveloperDir:error:");
    id context = ((id (*)(Class, SEL, NSString *, NSError **))objc_msgSend)(
        contextClass, sharedCtxSel, devDir, &error);
    if (!context) {
      fprintf(stderr, "Failed to open SimServiceContext: %s\n",
              error.localizedDescription.UTF8String ?: "unknown error");
      return 1;
    }

    SEL defaultSetSel = NSSelectorFromString(@"defaultDeviceSetWithError:");
    id deviceSet = ((id (*)(id, SEL, NSError **))objc_msgSend)(
        context, defaultSetSel, &error);
    if (!deviceSet) {
      fprintf(stderr, "Failed to open simulator device set: %s\n",
              error.localizedDescription.UTF8String ?: "unknown error");
      return 1;
    }

    NSUUID *uuid = [[NSUUID alloc] initWithUUIDString:udidString];
    if (!uuid) {
      fprintf(stderr, "Invalid simulator UDID: %s\n", udidString.UTF8String);
      return 1;
    }

    NSDictionary *devicesByUDID =
        ((id (*)(id, SEL))objc_msgSend)(deviceSet, NSSelectorFromString(@"devicesByUDID"));
    id device = devicesByUDID[uuid];
    if (!device) {
      fprintf(stderr, "Simulator not found: %s\n", udidString.UTF8String);
      return 1;
    }

    NSUInteger state = ((NSUInteger (*)(id, SEL))objc_msgSend)(
        device, NSSelectorFromString(@"state"));
    if (state != 3) {
      fprintf(stderr, "Simulator %s is not booted (state=%lu)\n",
              udidString.UTF8String, (unsigned long)state);
      return 1;
    }

    SEL initHIDSel = NSSelectorFromString(@"initWithDevice:error:");
    id hidClient = ((id (*)(id, SEL, id, NSError **))objc_msgSend)(
        [hidClientClass alloc], initHIDSel, device, &error);
    if (!hidClient) {
      fprintf(stderr, "Failed to create SimDeviceLegacyHIDClient: %s\n",
              error.localizedDescription.UTF8String ?: "unknown error");
      return 1;
    }

    dispatch_queue_t queue =
        dispatch_queue_create("com.midscene.simulator-hid", DISPATCH_QUEUE_SERIAL);
    writeJSON(@{@"ready" : @YES});

    char *line = NULL;
    size_t capacity = 0;
    ssize_t length = 0;
    while ((length = getline(&line, &capacity, stdin)) > 0) {
      @autoreleasepool {
        NSData *data = [NSData dataWithBytesNoCopy:line
                                            length:(NSUInteger)length
                                      freeWhenDone:NO];
        NSError *parseError = nil;
        NSDictionary *cmd = [NSJSONSerialization JSONObjectWithData:data
                                                            options:0
                                                              error:&parseError];
        if (![cmd isKindOfClass:NSDictionary.class]) {
          writeJSON(@{@"error" : @"Invalid JSON command"});
          continue;
        }
        id reqId = cmd[@"id"] ?: NSNull.null;
        NSString *op = cmd[@"op"];
        void *message = NULL;
        if ([op isEqualToString:@"touch"]) {
          NSString *phase = cmd[@"phase"];
          double x = [cmd[@"x"] doubleValue];
          double y = [cmd[@"y"] doubleValue];
          uint64_t edge = (uint64_t)[cmd[@"edge"] unsignedLongLongValue];
          uint64_t eventType = kNSEventLeftMouseDown;
          if ([phase isEqualToString:@"up"]) eventType = kNSEventLeftMouseUp;
          else if ([phase isEqualToString:@"move"])
            eventType = kNSEventLeftMouseDragged;
          CGPoint pt = CGPointMake(x, y);
          CGSize unit = CGSizeMake(1.0, 1.0);
          message = mouseFn(&pt, NULL, kDigitizerTarget, eventType, edge, unit);
        } else if ([op isEqualToString:@"key"]) {
          uint32_t code = [cmd[@"code"] unsignedIntValue];
          BOOL down = [cmd[@"down"] boolValue];
          message = keyFn(code, down ? kButtonDown : kButtonUp);
        } else if ([op isEqualToString:@"button"]) {
          NSString *button = cmd[@"button"];
          BOOL down = [cmd[@"down"] boolValue];
          uint32_t source =
              [button isEqualToString:@"lock"] ? kButtonLock : kButtonHome;
          message = buttonFn(source, down ? kButtonDown : kButtonUp, kHardwareTarget);
        } else {
          writeJSON(@{@"id" : reqId, @"error" : @"Unknown command"});
          continue;
        }
        NSError *sendError = sendIndigoMessage(hidClient, message, queue);
        if (sendError) {
          writeJSON(@{
            @"id" : reqId,
            @"error" : sendError.localizedDescription ?: @"HID send failed",
          });
        } else {
          writeJSON(@{@"id" : reqId, @"ok" : @YES});
        }
      }
    }
    free(line);
    return 0;
  }
}
