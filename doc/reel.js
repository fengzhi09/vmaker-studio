(() => {
  const video = document.getElementById('showreel');
  if (!video) return;
  const figure = document.getElementById('film');
  const playLink = document.querySelector('.cta .play');
  const status = document.getElementById('play-status');
  const END = 100.9;
  const chapters = Array.from(document.querySelectorAll('.chapters button[data-start]'))
    .map((button) => ({ button, start: Number(button.dataset.start) }))
    .filter(({ start }) => Number.isFinite(start))
    .sort((a, b) => a.start - b.start);
  let pendingTime = null;
  let requestId = 0;

  const clearStatus = () => {
    if (status) status.textContent = '';
  };
  const showStatus = () => {
    if (status) status.textContent = '暂时无法播放，请用播放器上的播放键重试。';
  };

  const updateChapter = () => {
    const time = video.currentTime;
    let active = null;
    chapters.forEach(({ button, start }, index) => {
      const end = chapters[index + 1] ? chapters[index + 1].start : END;
      if (time >= start && time < end) active = button;
    });
    chapters.forEach(({ button }) => {
      if (button === active) button.setAttribute('aria-current', 'time');
      else button.removeAttribute('aria-current');
    });
  };

  const revealPlayer = () => {
    if (!figure) return;
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    figure.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start', inline: 'nearest' });
    if (typeof video.focus === 'function') video.focus({ preventScroll: true });
  };

  const seekTo = (time) => {
    pendingTime = time;
    try {
      video.currentTime = time;
      if (video.readyState >= 1) pendingTime = null;
    } catch (error) {
      if (video.readyState >= 1) showStatus();
    }
    updateChapter();
  };

  const applyPending = () => {
    if (pendingTime !== null && video.readyState >= 1) {
      const time = pendingTime;
      pendingTime = null;
      try {
        video.currentTime = time;
      } catch (error) {
        showStatus();
      }
    }
    updateChapter();
  };

  const startAt = (time) => {
    revealPlayer();
    clearStatus();
    seekTo(time);
    const id = ++requestId;
    let result;
    try {
      result = video.play();
    } catch (error) {
      showStatus();
      return;
    }
    if (!result || typeof result.then !== 'function') return;
    result.then(() => {
      if (id === requestId) clearStatus();
    }).catch((error) => {
      if (id !== requestId || (error && error.name === 'AbortError')) return;
      showStatus();
    });
  };

  video.addEventListener('loadedmetadata', applyPending);
  video.addEventListener('playing', clearStatus);
  ['timeupdate', 'seeking', 'seeked', 'play', 'pause', 'ended', 'loadedmetadata', 'durationchange'].forEach((type) => {
    video.addEventListener(type, updateChapter);
  });

  if (playLink) {
    playLink.addEventListener('click', (event) => {
      event.preventDefault();
      startAt(0);
    });
  }
  chapters.forEach(({ button, start }) => {
    button.addEventListener('click', () => startAt(start));
  });
  updateChapter();
})();
