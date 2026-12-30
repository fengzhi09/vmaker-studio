(() => {
  const root = document.getElementById('film');
  if (!root) return;

  const tabs = Array.from(document.querySelectorAll('[data-reel-tab]'));
  const panels = Array.from(document.querySelectorAll('[data-reel-panel]'));
  const groups = Array.from(document.querySelectorAll('[data-reel-group]'));
  const navShowreel = document.querySelector('nav a[href="#film"]');
  const playEdit = document.getElementById('play-edit-reel');

  const buildReel = (key, end) => {
    const tab = tabs.find((item) => item.dataset.reelTab === key);
    const panel = panels.find((item) => item.dataset.reelPanel === key);
    const group = groups.find((item) => item.dataset.reelGroup === key);
    if (!tab || !panel || !group) return null;
    const video = panel.querySelector('video');
    if (!video) return null;
    const toJumps = (buttons) => buttons
      .map((button) => ({ button, start: Number(button.dataset.start) }))
      .filter(({ start }) => Number.isFinite(start));
    const chapters = toJumps(Array.from(group.querySelectorAll('.chapters button[data-start]')))
      .sort((a, b) => a.start - b.start);
    const jumps = toJumps(Array.from(group.querySelectorAll('button[data-start]')));
    return {
      key,
      end,
      tab,
      panel,
      group,
      video,
      status: panel.querySelector('.play-status'),
      chapters,
      jumps,
      pendingTime: null,
      requestId: 0,
    };
  };

  const edit = buildReel('edit', 72);
  const showreel = buildReel('showreel', 108);
  if (!edit || !showreel) return;
  const reels = [edit, showreel];
  const byKey = { edit, showreel };

  const clearStatus = (reel) => {
    if (reel.status) reel.status.textContent = '';
  };
  const showStatus = (reel) => {
    if (reel.status) reel.status.textContent = '暂时无法播放，请用播放器上的播放键重试。';
  };
  const prefersReducedMotion = () => Boolean(
    window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  );

  const updateChapter = (reel) => {
    const time = reel.video.currentTime;
    let active = null;
    reel.chapters.forEach(({ button, start }, index) => {
      const end = reel.chapters[index + 1] ? reel.chapters[index + 1].start : reel.end;
      if (time >= start && time < end) active = button;
    });
    reel.chapters.forEach(({ button }) => {
      if (button === active) button.setAttribute('aria-current', 'time');
      else button.removeAttribute('aria-current');
    });
  };

  const scrollToReel = () => {
    root.scrollIntoView({
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      block: 'start',
      inline: 'nearest',
    });
  };

  const revealPlayer = (reel) => {
    scrollToReel();
    if (typeof reel.video.focus === 'function') reel.video.focus({ preventScroll: true });
  };

  const applyPending = (reel) => {
    if (reel.pendingTime !== null && reel.video.readyState >= 1) {
      const time = reel.pendingTime;
      reel.pendingTime = null;
      try {
        reel.video.currentTime = time;
      } catch (error) {
        showStatus(reel);
      }
    }
    updateChapter(reel);
  };

  const seekTo = (reel, time) => {
    reel.pendingTime = time;
    if (reel.video.readyState >= 1) {
      try {
        reel.video.currentTime = time;
        reel.pendingTime = null;
      } catch (error) {
        showStatus(reel);
      }
    }
    updateChapter(reel);
  };

  const startAt = (reel, time) => {
    revealPlayer(reel);
    clearStatus(reel);
    seekTo(reel, time);
    const id = ++reel.requestId;
    let result;
    try {
      result = reel.video.play();
    } catch (error) {
      showStatus(reel);
      return;
    }
    if (!result || typeof result.then !== 'function') return;
    result.then(() => {
      if (id === reel.requestId) clearStatus(reel);
    }).catch((error) => {
      if (id !== reel.requestId || (error && error.name === 'AbortError')) return;
      showStatus(reel);
    });
  };

  const switchReel = (key) => {
    if (!byKey[key]) return;
    reels.forEach((reel) => {
      const active = reel.key === key;
      if (!active) {
        try {
          reel.video.pause();
        } catch (error) {
          // The video may not have loaded yet; pausing is still safe to ignore.
        }
        reel.requestId += 1;
        reel.pendingTime = null;
        clearStatus(reel);
      }
      reel.tab.setAttribute('aria-pressed', active ? 'true' : 'false');
      reel.panel.hidden = !active;
      reel.group.hidden = !active;
    });
  };

  reels.forEach((reel) => {
    reel.video.addEventListener('loadedmetadata', () => applyPending(reel));
    reel.video.addEventListener('playing', () => clearStatus(reel));
    reel.video.addEventListener('error', () => showStatus(reel));
    Array.from(reel.video.querySelectorAll('source')).forEach((source) => {
      source.addEventListener('error', () => showStatus(reel));
    });
    ['timeupdate', 'seeking', 'seeked', 'play', 'pause', 'ended', 'loadedmetadata', 'durationchange'].forEach((type) => {
      reel.video.addEventListener(type, () => updateChapter(reel));
    });
    reel.jumps.forEach(({ button, start }) => {
      button.addEventListener('click', () => {
        switchReel(reel.key);
        startAt(reel, start);
      });
    });
  });

  tabs.forEach((tab) => {
    tab.addEventListener('click', () => switchReel(tab.dataset.reelTab));
  });

  if (playEdit) {
    playEdit.addEventListener('click', (event) => {
      event.preventDefault();
      switchReel('edit');
      startAt(edit, 0);
    });
  }

  if (navShowreel) {
    navShowreel.addEventListener('click', (event) => {
      event.preventDefault();
      switchReel('showreel');
      scrollToReel();
    });
  }

  const syncFromHash = () => {
    if (window.location.hash === '#film') switchReel('showreel');
  };
  window.addEventListener('hashchange', syncFromHash);

  switchReel('edit');
  syncFromHash();
  reels.forEach(updateChapter);
})();
