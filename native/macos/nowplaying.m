// 琉璃音乐 macOS Now Playing 桥。
// Electron 主进程通过 stdin 写入一行一个 JSON 状态；这里写入 MPNowPlayingInfoCenter，
// 同时把系统播放键转成 {"action":"play"} 这样的 JSON 从 stdout 回传。
// 只依赖 macOS 自带的 MediaPlayer / AppKit，不引入第三方库。

#import <Foundation/Foundation.h>
#import <MediaPlayer/MediaPlayer.h>
#import <AppKit/AppKit.h>
#include <dispatch/dispatch.h>
#include <stdio.h>
#include <string.h>

static NSMutableDictionary<NSString *, NSImage *> *artCache = nil;
static dispatch_queue_t ioQueue = nil;
static NSMutableDictionary *currentInfo = nil;
static NSString *currentArtworkURL = nil;

static void emitJSON(NSDictionary *obj) {
  if (![NSJSONSerialization isValidJSONObject:obj]) return;
  NSData *data = [NSJSONSerialization dataWithJSONObject:obj options:0 error:nil];
  if (!data) return;
  NSString *line = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
  if (!line) return;
  printf("%s\n", line.UTF8String);
  fflush(stdout);
}

static void emitAction(NSString *action, NSDictionary *extra) {
  NSMutableDictionary *obj = [NSMutableDictionary dictionaryWithObject:action forKey:@"action"];
  if (extra) [obj addEntriesFromDictionary:extra];
  emitJSON(obj);
}

static NSImage *loadArtwork(NSString *url) {
  if (!url.length) return nil;
  NSImage *cached = artCache[url];
  if (cached) return cached;
  if (artCache.count > 12) [artCache removeAllObjects];
  NSURL *u = [NSURL URLWithString:url];
  if (!u) return nil;
  NSData *data = [NSData dataWithContentsOfURL:u options:0 error:nil];
  if (!data.length) return nil;
  NSImage *img = [[NSImage alloc] initWithData:data];
  if (img) artCache[url] = img;
  return img;
}

static void attachArtwork(NSString *url) {
  if (!url.length) return;
  currentArtworkURL = [url copy];
  dispatch_async(ioQueue, ^{
    NSImage *img = loadArtwork(url);
    if (!img) return;
    dispatch_async(dispatch_get_main_queue(), ^{
      if (!currentInfo || ![currentArtworkURL isEqualToString:url]) return;
      MPMediaItemArtwork *art = [[MPMediaItemArtwork alloc] initWithBoundsSize:img.size
                                                              requestHandler:^(CGSize size) { return img; }];
      if (art) {
        currentInfo[MPMediaItemPropertyArtwork] = art;
        [MPNowPlayingInfoCenter defaultCenter].nowPlayingInfo = [currentInfo copy];
      }
    });
  });
}

static void updateState(NSDictionary *state) {
  if (![state isKindOfClass:[NSDictionary class]]) return;
  NSString *title = [state[@"title"] isKindOfClass:[NSString class]] ? state[@"title"] : @"";
  NSString *artist = [state[@"artist"] isKindOfClass:[NSString class]] ? state[@"artist"] : @"";
  NSString *album = [state[@"album"] isKindOfClass:[NSString class]] ? state[@"album"] : @"";
  NSString *artwork = [state[@"artwork"] isKindOfClass:[NSString class]] ? state[@"artwork"] : @"";
  BOOL playing = [state[@"playing"] boolValue];
  double duration = [state[@"duration"] doubleValue];
  double position = [state[@"position"] doubleValue];
  double rate = [state[@"rate"] doubleValue];
  if (rate <= 0) rate = 1;

  MPNowPlayingInfoCenter *center = [MPNowPlayingInfoCenter defaultCenter];
  if (!title.length) {
    currentInfo = nil;
    center.nowPlayingInfo = nil;
    center.playbackState = MPNowPlayingPlaybackStateStopped;
    return;
  }

  NSMutableDictionary *info = [NSMutableDictionary dictionary];
  info[MPMediaItemPropertyTitle] = title;
  if (artist.length) info[MPMediaItemPropertyArtist] = artist;
  if (album.length) info[MPMediaItemPropertyAlbumTitle] = album;
  if (duration > 0) info[MPMediaItemPropertyPlaybackDuration] = @(duration);
  info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = @(MAX(0, position));
  info[MPNowPlayingInfoPropertyPlaybackRate] = @(playing ? rate : 0);
  info[MPNowPlayingInfoPropertyMediaType] = @(MPNowPlayingInfoMediaTypeAudio);
  if ([state[@"trackId"] isKindOfClass:[NSString class]] && [state[@"trackId"] length]) {
    info[MPNowPlayingInfoPropertyExternalContentIdentifier] = state[@"trackId"];
  }
  if ([state[@"pageUrl"] isKindOfClass:[NSString class]] && [state[@"pageUrl"] length]) {
    NSURL *assetURL = [NSURL URLWithString:state[@"pageUrl"]];
    if (assetURL) info[MPNowPlayingInfoPropertyAssetURL] = assetURL;
  }
  currentInfo = info;
  center.nowPlayingInfo = [info copy];
  center.playbackState = playing ? MPNowPlayingPlaybackStatePlaying : MPNowPlayingPlaybackStatePaused;
  if (artwork.length) attachArtwork(artwork);
}

static void setupRemoteCommands(void) {
  MPRemoteCommandCenter *center = [MPRemoteCommandCenter sharedCommandCenter];
  center.playCommand.enabled = YES;
  center.pauseCommand.enabled = YES;
  center.togglePlayPauseCommand.enabled = YES;
  center.nextTrackCommand.enabled = YES;
  center.previousTrackCommand.enabled = YES;
  center.stopCommand.enabled = YES;
  center.changePlaybackPositionCommand.enabled = YES;

  [center.playCommand addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
    emitAction(@"play", nil); return MPRemoteCommandHandlerStatusSuccess;
  }];
  [center.pauseCommand addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
    emitAction(@"pause", nil); return MPRemoteCommandHandlerStatusSuccess;
  }];
  [center.togglePlayPauseCommand addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
    emitAction(@"toggle", nil); return MPRemoteCommandHandlerStatusSuccess;
  }];
  [center.nextTrackCommand addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
    emitAction(@"next", nil); return MPRemoteCommandHandlerStatusSuccess;
  }];
  [center.previousTrackCommand addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
    emitAction(@"prev", nil); return MPRemoteCommandHandlerStatusSuccess;
  }];
  [center.stopCommand addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
    emitAction(@"stop", nil); return MPRemoteCommandHandlerStatusSuccess;
  }];
  [center.changePlaybackPositionCommand addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
    MPChangePlaybackPositionCommandEvent *e = (MPChangePlaybackPositionCommandEvent *)event;
    emitAction(@"seek", @{ @"position": @(e.positionTime) });
    return MPRemoteCommandHandlerStatusSuccess;
  }];
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    artCache = [NSMutableDictionary dictionary];
    ioQueue = dispatch_queue_create("com.wj5666619.liuli.nowplaying.art", DISPATCH_QUEUE_SERIAL);
    setupRemoteCommands();
    emitJSON(@{ @"action": @"ready" });

    dispatch_async(dispatch_get_global_queue(DISPATCH_QUEUE_PRIORITY_LOW, 0), ^{
      char buf[65536];
      while (fgets(buf, sizeof(buf), stdin)) {
        @autoreleasepool {
          NSString *line = [[NSString alloc] initWithBytes:buf length:strlen(buf) encoding:NSUTF8StringEncoding];
          if (!line.length) continue;
          NSData *data = [line dataUsingEncoding:NSUTF8StringEncoding];
          id obj = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
          if ([obj isKindOfClass:[NSDictionary class]]) {
            dispatch_async(dispatch_get_main_queue(), ^{ updateState((NSDictionary *)obj); });
          }
        }
      }
    });
    dispatch_main();
  }
  return 0;
}
