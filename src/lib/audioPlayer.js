// A station keeps its existing public ID and primary URL. Optional publisher-verified
// backup URLs are tried only after recoverable failures, never as extra players.
export function getStationStreamUrls(station) {
  if (!station?.url) return [];
  const backups = Array.isArray(station.fallbackUrls) ? station.fallbackUrls : [];
  const unique = [station.url];
  for (const value of backups) {
    if (typeof value !== 'string' || unique.includes(value)) continue;
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' || url.username || url.password) continue;
    } catch {
      continue;
    }
    unique.push(value);
    if (unique.length === 4) break;
  }
  return unique;
}

export function createInitialPlayerState(stations, options = {}) {
  const selected =
    stations.find((station) => station.id === options.initialStationId) || stations[0];
  return {
    selectedStationId: selected?.id || null,
    playingStationId: null,
    status: 'idle',
    wantsToPlay: false,
    interrupted: false,
    error: null,
    retryAttempt: 0,
    streamSourceIndex: 0,
    volume: Number.isFinite(options.initialVolume)
      ? Math.min(1, Math.max(0, options.initialVolume))
      : 1,
    muted: options.initialMuted === true,
    canChangeVolume: true,
    online: options.initialOnline !== false,
  };
}

function playbackError(error, playedBefore) {
  if (error?.name === 'NotAllowedError') {
    return {
      code: 'blocked',
      message: 'Playback was blocked. Press Play to start the station.',
      recoverable: false,
    };
  }
  if (!playedBefore && (error?.name === 'NotSupportedError' || error?.code === 4)) {
    return {
      code: 'unsupported',
      message: 'This stream is unavailable or its format is not supported.',
      recoverable: false,
    };
  }
  if (error?.code === 3) {
    return {
      code: 'decode',
      message: 'This stream could not be decoded. Try another station.',
      recoverable: false,
    };
  }
  return {
    code: error?.code === 'timeout' ? 'timeout' : 'network',
    message:
      error?.code === 'timeout'
        ? 'The station took too long to connect.'
        : 'The connection to the station was interrupted.',
    recoverable: true,
  };
}

export function createAudioPlayer({
  stations,
  createAudio = () => new Audio(),
  connectionTimeoutMs = 15000,
  retryDelays = [1000, 2000, 4000, 8000, 15000],
  loadHls = () => import('./hlsPlayback'),
  ...options
}) {
  const audio = createAudio();
  audio.preload = 'none';
  let state = createInitialPlayerState(stations, options);
  let disposed = false;
  let generation = 0;
  let active = null;
  let timeout = null;
  let retryTimer = null;
  let failures = 0;
  let sourceIndex = 0;
  let hlsSource = null;
  let playedBefore = false;
  const listeners = new Set();

  function publish(patch) {
    if (disposed) return;
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener(state));
  }

  // Probe before assigning a source; some mobile browsers ignore volume writes.
  try {
    const before = audio.volume;
    const probe = before === 0.5 ? 0.25 : 0.5;
    audio.volume = probe;
    state.canChangeVolume = Math.abs(audio.volume - probe) < 0.001;
    audio.volume = state.canChangeVolume ? state.volume : before;
    state.volume = audio.volume;
  } catch {
    state.canChangeVolume = false;
  }
  audio.muted = state.muted;

  function clearTimeouts() {
    clearTimeout(timeout);
    clearTimeout(retryTimer);
    timeout = null;
    retryTimer = null;
  }

  function invalidate() {
    generation += 1;
    clearTimeouts();
    if (active) {
      active.removeListeners();
      active.resolve(false);
      active = null;
    }
  }

  function releaseSource() {
    hlsSource?.destroy();
    hlsSource = null;
    audio.pause();
    if (audio.getAttribute('src') !== null) {
      audio.removeAttribute('src');
      audio.load();
    }
  }

  function fail(attempt, error) {
    if (disposed || active !== attempt || !state.wantsToPlay) return;
    const problem = playbackError(error, playedBefore);
    invalidate();
    releaseSource();
    if (!state.online) {
      publish({ status: 'buffering', playingStationId: null, error: null });
      return;
    }
    if (problem.recoverable && failures < retryDelays.length) {
      const delay = retryDelays[failures];
      failures += 1;
      const urls = getStationStreamUrls(attempt.station);
      sourceIndex = Math.min(sourceIndex + 1, urls.length - 1);
      publish({
        status: 'connecting',
        playingStationId: null,
        retryAttempt: failures,
        streamSourceIndex: sourceIndex,
        error: null,
      });
      retryTimer = setTimeout(() => {
        retryTimer = null;
        reconnect();
      }, delay);
      return;
    }
    publish({ status: 'error', playingStationId: null, wantsToPlay: false, error: problem });
  }

  function sampleProgress(attempt) {
    const time = audio.currentTime;
    if (!Number.isFinite(time) || time === attempt.time) return false;
    attempt.time = time;
    return true;
  }

  function armTimeout(attempt) {
    if (timeout !== null) return;
    timeout = setTimeout(() => {
      timeout = null;
      if (disposed || active !== attempt || !state.wantsToPlay) return;
      if (attempt.hasPlayed) {
        if (audio.paused) {
          pause({ retainSource: true, interrupted: true });
          return;
        }
        if (sampleProgress(attempt)) {
          armTimeout(attempt);
          return;
        }
      }
      fail(attempt, { code: 'timeout' });
    }, connectionTimeoutMs);
  }

  function reconnect() {
    if (disposed || !state.wantsToPlay) return;
    options.beforeReconnect?.();
    if (!disposed && state.wantsToPlay) return startAttempt();
  }

  function startAttempt() {
    invalidate();
    releaseSource();
    const station = stations.find((item) => item.id === state.selectedStationId);
    if (!station || disposed || !state.wantsToPlay) return Promise.resolve(false);
    const streamUrl = getStationStreamUrls(station)[sourceIndex];
    if (!streamUrl) return Promise.resolve(false);
    if (!state.online) {
      publish({ status: 'buffering', playingStationId: null });
      return Promise.resolve(false);
    }

    let resolve;
    const result = new Promise((settle) => {
      resolve = settle;
    });
    const attempt = {
      generation,
      station,
      resolve,
      result,
      hasPlayed: false,
      time: audio.currentTime,
      removeListeners: () => {},
    };
    active = attempt;
    const isCurrent = () =>
      !disposed &&
      active === attempt &&
      generation === attempt.generation &&
      state.wantsToPlay &&
      state.selectedStationId === station.id &&
      (!audio.currentSrc ||
        audio.currentSrc === streamUrl ||
        (active === attempt && hlsSource?.matches(audio.currentSrc)));
    const confirmPlaying = () => {
      if (!isCurrent() || audio.paused || audio.ended || audio.readyState < 3) return;
      clearTimeout(timeout);
      timeout = null;
      attempt.hasPlayed = true;
      playedBefore = true;
      attempt.time = audio.currentTime;
      if (state.online) armTimeout(attempt);
      publish({ status: 'playing', playingStationId: station.id, error: null });
      resolve(true);
    };
    const waitForData = () => {
      if (!isCurrent() || audio.paused || audio.readyState >= 3) return;
      publish({ status: attempt.hasPlayed ? 'buffering' : 'connecting' });
      if (state.online) armTimeout(attempt);
    };
    const events = {
      playing: confirmPlaying,
      waiting: waitForData,
      stalled: waitForData,
      timeupdate: () => {
        if (!isCurrent() || !attempt.hasPlayed || audio.paused || !sampleProgress(attempt)) return;
        clearTimeout(timeout);
        timeout = null;
        if (state.online) armTimeout(attempt);
        if (state.status !== 'playing') confirmPlaying();
      },
      error: () => {
        if (isCurrent() && audio.error) fail(attempt, audio.error);
      },
      ended: () => {
        if (isCurrent() && audio.ended) fail(attempt, { code: 'ended' });
      },
      pause: () => {
        if (isCurrent() && attempt.hasPlayed && audio.paused && !audio.ended && !audio.error)
          pause({ retainSource: true, interrupted: true });
      },
    };
    Object.entries(events).forEach(([name, handler]) => audio.addEventListener(name, handler));
    attempt.removeListeners = () =>
      Object.entries(events).forEach(([name, handler]) => audio.removeEventListener(name, handler));
    publish({ status: 'connecting', playingStationId: null, error: null });
    armTimeout(attempt);
    const playCurrent = () => {
      if (active !== attempt || generation !== attempt.generation || !state.wantsToPlay) return;
      try {
        Promise.resolve(audio.play())
          .then(confirmPlaying)
          .catch((error) => {
            if (active === attempt && generation === attempt.generation) fail(attempt, error);
          });
      } catch (error) {
        fail(attempt, error);
      }
    };
    const hls = station.streamType === 'hls' || /\.m3u8(?:$|[?#])/i.test(streamUrl);
    if (hls && !audio.canPlayType?.('application/vnd.apple.mpegurl')) {
      loadHls()
        .then(({ attachHls }) => {
          if (active !== attempt || generation !== attempt.generation || !state.wantsToPlay) return;
          hlsSource = attachHls(audio, streamUrl, {
            ready: playCurrent,
            error: (error) => {
              if (active === attempt && generation === attempt.generation) fail(attempt, error);
            },
          });
          hlsSource.start();
        })
        .catch((error) => {
          if (active === attempt) fail(attempt, error);
        });
    } else {
      try {
        audio.src = streamUrl;
        audio.load();
        playCurrent();
      } catch (error) {
        fail(attempt, error);
      }
    }
    return result;
  }

  // Android can deliver Play before the queued pause event reaches the page.
  function isPlaybackRequested() {
    return state.wantsToPlay && !(active?.hasPlayed && audio.paused);
  }

  function play() {
    if (disposed) return Promise.resolve(false);
    if (isPlaybackRequested()) return active?.result || Promise.resolve(state.status === 'playing');
    if (!state.selectedStationId) return Promise.resolve(false);
    failures = 0;
    sourceIndex = 0;
    playedBefore = false;
    publish({
      wantsToPlay: true,
      interrupted: false,
      retryAttempt: 0,
      streamSourceIndex: 0,
      error: null,
    });
    return startAttempt();
  }

  function pause({ retainSource = false, interrupted = false } = {}) {
    if (disposed) return;
    // A media key and the audio element can both report the same interruption.
    if (retainSource && state.status === 'paused') return;
    const hadPlayingSource = state.playingStationId !== null;
    invalidate();
    sourceIndex = 0;
    publish({
      wantsToPlay: false,
      interrupted,
      status: 'paused',
      playingStationId: null,
      error: null,
      retryAttempt: 0,
      streamSourceIndex: 0,
    });
    // System media controls need the paused audio resource to stay available
    // for Android to potentially keep a resumable media notification.
    // An unconfirmed connection or ordinary app/timer pause still unloads it.
    if (retainSource && hadPlayingSource && audio.getAttribute('src') !== null) {
      hlsSource?.pause();
      audio.pause();
    } else {
      releaseSource();
    }
  }

  function selectStation(id) {
    if (disposed || !stations.some((station) => station.id === id)) return Promise.resolve(false);
    if (id === state.selectedStationId && isPlaybackRequested())
      return active?.result || Promise.resolve(state.status === 'playing');
    invalidate();
    failures = 0;
    sourceIndex = 0;
    playedBefore = false;
    publish({
      selectedStationId: id,
      playingStationId: null,
      status: state.online ? 'connecting' : 'buffering',
      wantsToPlay: true,
      interrupted: false,
      retryAttempt: 0,
      streamSourceIndex: 0,
      error: null,
    });
    return startAttempt();
  }

  function step(offset) {
    if (!stations.length) return Promise.resolve(false);
    const index = stations.findIndex((station) => station.id === state.selectedStationId);
    return selectStation(stations[(index + offset + stations.length) % stations.length].id);
  }

  function setOnline(online) {
    if (disposed || state.online === online) return;
    publish({ online });
    if (!online) {
      clearTimeouts();
      if (state.wantsToPlay && state.status !== 'playing') publish({ status: 'buffering' });
    } else if (state.wantsToPlay) {
      if (active?.hasPlayed && audio.paused) pause({ retainSource: true, interrupted: true });
      else if (state.status !== 'playing') reconnect();
      else if (active) armTimeout(active);
    }
  }

  function syncVolume() {
    publish({ volume: audio.volume, muted: audio.muted });
  }
  // Follow an actual browser/device Play request on a retained paused resource.
  // This is not a timer-based guess that a phone call has ended.
  function resumeFromDevice() {
    if (
      disposed ||
      state.wantsToPlay ||
      state.status !== 'paused' ||
      audio.paused ||
      audio.getAttribute('src') === null
    )
      return;
    options.beforeReconnect?.();
    if (!disposed && !audio.paused && audio.getAttribute('src') !== null) play();
  }
  audio.addEventListener('volumechange', syncVolume);
  audio.addEventListener('play', resumeFromDevice);

  return {
    getSnapshot: () => state,
    getStation: () => stations.find((station) => station.id === state.selectedStationId),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    play,
    pause,
    selectStation,
    forgetStation(id) {
      if (disposed || state.selectedStationId !== id) return;
      pause();
      publish({ selectedStationId: stations.find((s) => s.id !== id)?.id || null, status: 'idle' });
    },
    togglePlay: () => (isPlaybackRequested() ? pause() : play()),
    nextStation: () => step(1),
    prevStation: () => step(-1),
    retry() {
      pause();
      return play();
    },
    setOnline,
    setVolume(value) {
      if (disposed || !Number.isFinite(value) || !state.canChangeVolume) return;
      const volume = Math.min(1, Math.max(0, value));
      try {
        audio.volume = volume;
        publish({ volume: audio.volume, canChangeVolume: Math.abs(audio.volume - volume) < 0.001 });
      } catch {
        publish({ canChangeVolume: false });
      }
    },
    toggleMute() {
      if (!disposed) {
        audio.muted = !audio.muted;
        syncVolume();
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      invalidate();
      listeners.clear();
      audio.removeEventListener('volumechange', syncVolume);
      audio.removeEventListener('play', resumeFromDevice);
      releaseSource();
    },
  };
}
