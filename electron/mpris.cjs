'use strict';

/* Linux MPRIS 2.2 服务。只依赖 dbus-native（纯 JS），在 Linux 上按需启动。
 * 状态由主进程推入；播放 / 暂停 / 切歌 / 定位 / 音量 / 循环 / 随机都回传成
 * media:command，复用现有的托盘与全局媒体键同一条通道。 */

const crypto = require('crypto');
const { sessionBus, defineInterface, Variant } = require('dbus-native');

const PATH = '/org/mpris/MediaPlayer2';
const NAME = 'org.mpris.MediaPlayer2.liuli';
const TRACK_PREFIX = '/com/liuli/music/track/';

function trackPath(id) {
  const hex = crypto.createHash('sha1').update(String(id || 'none')).digest('hex');
  return TRACK_PREFIX + hex;
}

function createMpris(opts) {
  const getState = opts.getState;
  const onCommand = opts.onCommand;
  const onRaise = opts.onRaise || (() => {});
  const onQuit = opts.onQuit || (() => {});
  let bus = null;
  let player = null;
  let last = {};
  let closed = false;

  const state = () => getState() || {};
  const duration = () => Math.max(0, Number(state().duration) || 0);
  const position = () => {
    const s = state();
    const p = Math.max(0, Number(s.position) || 0);
    if (!s.playing || !s.receivedAt) return Math.min(duration(), p);
    const elapsed = (Date.now() - s.receivedAt) / 1000 * (Number(s.rate) || 1);
    return Math.min(duration(), p + Math.max(0, elapsed));
  };
  const mic = seconds => Math.max(0, Math.round((Number(seconds) || 0) * 1e6));
  const playback = () => {
    const s = state();
    if (s.trackId) return s.playing ? 'Playing' : 'Paused';
    return s.playing ? 'Playing' : 'Stopped';
  };
  const loopStatus = () => (state().mode === 'one' ? 'Track' : 'Playlist');
  const shuffle = () => state().mode === 'shuffle';
  const volume = () => {
    const s = state();
    return Math.max(0, Math.min(1, Number(s.volume) || 0));
  };

  function metadata() {
    const s = state();
    const id = s.trackId || 'none';
    const meta = {
      'mpris:trackid': new Variant('o', trackPath(id)),
      'mpris:length': new Variant('x', mic(duration()))
    };
    if (s.title) meta['xesam:title'] = new Variant('s', String(s.title));
    if (s.artist) meta['xesam:artist'] = new Variant('as', [String(s.artist)]);
    if (s.album) meta['xesam:album'] = new Variant('s', String(s.album));
    if (s.artwork && /^(https?:|file:)/i.test(String(s.artwork))) {
      meta['mpris:artUrl'] = new Variant('s', String(s.artwork));
    }
    if (s.pageUrl) meta['xesam:url'] = new Variant('s', String(s.pageUrl));
    return meta;
  }

  function command(action, extra) {
    try { onCommand(Object.assign({ action }, extra || {})); } catch (e) { /* 主窗口没准备好时忽略 */ }
  }

  function interfaces() {
    const root = defineInterface({
      name: 'org.mpris.MediaPlayer2',
      methods: {
        Raise: { in: {}, out: {}, handler: () => onRaise() },
        Quit: { in: {}, out: {}, handler: () => onQuit() }
      },
      properties: {
        CanQuit: { type: 'b', access: 'read', get: () => true },
        CanRaise: { type: 'b', access: 'read', get: () => true },
        HasTrackList: { type: 'b', access: 'read', get: () => false },
        Identity: { type: 's', access: 'read', get: () => '琉璃音乐' },
        DesktopEntry: { type: 's', access: 'read', get: () => 'liuli-music' },
        SupportedUriSchemes: { type: 'as', access: 'read', get: () => [] },
        SupportedMimeTypes: { type: 'as', access: 'read', get: () => [] }
      }
    });
    const playerIface = defineInterface({
      name: 'org.mpris.MediaPlayer2.Player',
      methods: {
        Next: { in: {}, out: {}, handler: () => command('next') },
        Previous: { in: {}, out: {}, handler: () => command('prev') },
        Pause: { in: {}, out: {}, handler: () => command('pause') },
        PlayPause: { in: {}, out: {}, handler: () => command(state().playing ? 'pause' : 'play') },
        Stop: { in: {}, out: {}, handler: () => command('stop') },
        Play: { in: {}, out: {}, handler: () => command('play') },
        Seek: { in: { Offset: 'x' }, out: {}, handler: ({ Offset }) => {
          const target = Math.max(0, Math.min(duration(), position() + Number(Offset) / 1e6));
          command('seek', { position: target });
          try { playerIface.emit.Seeked(mic(target)); } catch (e) { /* ignore */ }
        }},
        SetPosition: { in: { TrackId: 'o', Position: 'x' }, out: {}, handler: ({ TrackId, Position }) => {
          if (String(TrackId || '') !== trackPath(state().trackId || 'none')) return;
          const target = Math.max(0, Math.min(duration(), Number(Position) / 1e6));
          command('seek', { position: target });
          try { playerIface.emit.Seeked(mic(target)); } catch (e) { /* ignore */ }
        }},
        OpenUri: { in: { Uri: 's' }, out: {}, handler: ({ Uri }) => command('open-uri', { uri: String(Uri || '') }) }
      },
      properties: {
        PlaybackStatus: { type: 's', access: 'read', get: playback },
        LoopStatus: { type: 's', access: 'readwrite', get: loopStatus, set: v => {
          state().mode = v === 'Track' ? 'one' : 'list';
          command('loop', { mode: state().mode });
        } },
        Rate: { type: 'd', access: 'read', get: () => Number(state().rate) || 1 },
        Shuffle: { type: 'b', access: 'readwrite', get: shuffle, set: v => {
          state().mode = v ? 'shuffle' : 'list';
          command('shuffle', { on: !!v });
        } },
        Metadata: { type: 'a{sv}', access: 'read', get: metadata },
        Volume: { type: 'd', access: 'readwrite', get: volume, set: v => {
          const level = Math.max(0, Math.min(1, Number(v) || 0));
          state().volume = level;
          command('volume', { volume: level });
        } },
        Position: { type: 'x', access: 'read', get: () => mic(position()) },
        MinimumRate: { type: 'd', access: 'read', get: () => 0.5 },
        MaximumRate: { type: 'd', access: 'read', get: () => 4 },
        CanGoNext: { type: 'b', access: 'read', get: () => true },
        CanGoPrevious: { type: 'b', access: 'read', get: () => true },
        CanPlay: { type: 'b', access: 'read', get: () => true },
        CanPause: { type: 'b', access: 'read', get: () => true },
        CanSeek: { type: 'b', access: 'read', get: () => true },
        CanControl: { type: 'b', access: 'read', get: () => true }
      },
      signals: { Seeked: { args: { Position: 'x' } } }
    });
    return { root, player: playerIface };
  }

  async function start() {
    if (closed) return false;
    bus = sessionBus();
    bus.connection.on('error', err => {
      console.warn('MPRIS_BUS_ERROR', err && err.message);
    });
    const ifaces = interfaces();
    player = ifaces.player;
    await bus.export(PATH, ifaces.root);
    await bus.export(PATH, player);
    const reply = await bus.requestName(NAME, 0);
    if (reply !== 1 && reply !== 4) {
      // 1 = primary owner, 4 = already ours; 3 = 名字被另一个实例占用。
      throw new Error(`MPRIS 名称被占用 (${reply})`);
    }
    console.log('MPRIS_READY', NAME);
    return true;
  }

  function publish(next) {
    if (!player || !next) return;
    const s = next;
    const prev = last;
    last = { trackId: s.trackId, title: s.title, artist: s.artist, album: s.album, artwork: s.artwork, pageUrl: s.pageUrl, duration: s.duration, playing: !!s.playing, volume: s.volume, rate: s.rate, mode: s.mode };
    const changed = {};
    if (prev.trackId !== s.trackId || prev.title !== s.title || prev.artist !== s.artist || prev.album !== s.album || prev.artwork !== s.artwork || prev.pageUrl !== s.pageUrl || prev.duration !== s.duration) changed.Metadata = metadata();
    if (prev.volume !== s.volume) changed.Volume = volume();
    if (prev.rate !== s.rate) changed.Rate = Number(s.rate) || 1;
    if (prev.mode !== s.mode) {
      changed.LoopStatus = loopStatus();
      changed.Shuffle = shuffle();
    }
    if (prev.playing !== !!s.playing) changed.PlaybackStatus = playback();
    if (!Object.keys(changed).length) return;
    try { bus.emitPropertiesChanged(PATH, 'org.mpris.MediaPlayer2.Player', changed); }
    catch (e) { /* 总线断掉时不再刷日志 */ }
  }

  function stop() {
    if (closed) return;
    closed = true;
    try { bus && bus.close(); } catch (e) { /* ignore */ }
    bus = null;
    player = null;
  }

  return { start, publish, stop };
}

module.exports = { createMpris, NAME, PATH };
