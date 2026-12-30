/* VMaker human manual: chapter routing, search, mobile TOC, and video pausing. No dependencies. */
(function () {
  'use strict';

  var root = document.documentElement;
  root.classList.add('manual-js');

  var article = document.getElementById('manual-article');
  var toc = document.getElementById('manual-toc');
  var topPager = document.getElementById('manual-pager-top');
  var bottomPager = document.getElementById('manual-pager-bottom');
  var sidebar = document.getElementById('manual-sidebar');
  var mobileToggle = document.getElementById('manual-mobile-toggle');
  var searchInput = document.getElementById('manual-search-input');
  var clearButton = document.getElementById('manual-search-clear');
  var searchStatus = document.getElementById('manual-search-status');
  var searchResults = document.getElementById('manual-search-results');
  var tocTitle = document.getElementById('manual-toc-title');
  var header = document.querySelector('.manual-header');

  if (!article || !toc) return;

  var sections = Array.prototype.filter.call(article.children, function (el) {
    return el.tagName === 'SECTION' && el.id;
  });
  if (!sections.length) return;

  var sectionMap = new Map();
  sections.forEach(function (section) { sectionMap.set(section.id, section); });

  var tocLinks = Array.prototype.filter.call(toc.children, function (el) {
    return el.tagName === 'A';
  });

  var currentSection = null;

  function getTitle(section) {
    var heading = section.querySelector('h2');
    var text = heading ? heading.textContent : '';
    text = text.replace(/\s+/g, ' ').trim();
    return text || section.id;
  }

  var chapterMeta = sections.map(function (section) {
    return { id: section.id, title: getTitle(section), section: section };
  });

  function idFromHash(hash) {
    var raw = String(hash || '').replace(/^#/, '');
    if (!raw) return '';
    try { return decodeURIComponent(raw); } catch (error) { return raw; }
  }

  function isMobile() {
    return window.matchMedia('(max-width: 900px)').matches;
  }

  function setMobileOpen(open) {
    if (!sidebar) return;
    sidebar.classList.toggle('is-open', open);
    if (mobileToggle) {
      mobileToggle.setAttribute('aria-expanded', String(open));
      var state = mobileToggle.querySelector('.manual-mobile-toggle-state');
      if (state) state.textContent = open ? '收起' : '展开';
    }
  }

  if (mobileToggle && sidebar) {
    mobileToggle.addEventListener('click', function () {
      var willOpen = !sidebar.classList.contains('is-open');
      setMobileOpen(willOpen);
      if (willOpen) {
        var headerHeight = header ? header.getBoundingClientRect().height : 0;
        var top = window.scrollY + sidebar.getBoundingClientRect().top - headerHeight - 8;
        window.scrollTo(0, Math.max(0, top));
      }
    });
  }

  if (window.matchMedia) {
    var mobileQuery = window.matchMedia('(max-width: 900px)');
    var onQueryChange = function (event) {
      if (!event.matches) setMobileOpen(false);
    };
    if (mobileQuery.addEventListener) mobileQuery.addEventListener('change', onQueryChange);
    else if (mobileQuery.addListener) mobileQuery.addListener(onQueryChange);
  }

  function pauseVideos(section) {
    if (!section) return;
    section.querySelectorAll('video').forEach(function (video) {
      if (!video.paused) {
        try { video.pause(); } catch (error) { /* ignore */ }
      }
      if (video.readyState > 0 || video.currentSrc) {
        try { video.load(); } catch (error) { /* ignore */ }
      }
    });
  }

  function scrollToChapterTop() {
    var isRoles = currentSection && currentSection.id === 'roles';
    var target = (topPager && !topPager.hidden && !isRoles) ? topPager : currentSection;
    if (isRoles) target = article.querySelector('.manual-intro') || currentSection;
    if (!target) return;
    var headerHeight = header ? header.getBoundingClientRect().height : 0;
    var top = window.scrollY + target.getBoundingClientRect().top - headerHeight - 18;
    window.scrollTo(0, Math.max(0, top));
  }

  function focusChapter(section) {
    var heading = section ? section.querySelector('h2') : null;
    if (!heading) return;
    if (!heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
    try { heading.focus({ preventScroll: true }); } catch (error) { heading.focus(); }
  }

  function writeHash(id, mode) {
    var url = '#' + id;
    try {
      if (mode === 'push') window.history.pushState({ chapter: id }, '', url);
      else window.history.replaceState({ chapter: id }, '', url);
    } catch (error) {
      window.location.hash = id;
    }
  }

  function createPagerLink(meta, direction) {
    var link = document.createElement('a');
    link.className = 'manual-pager-link ' + (direction === 'prev' ? 'is-prev' : 'is-next');
    link.href = '#' + meta.id;
    link.setAttribute('data-chapter-target', meta.id);

    var dir = document.createElement('span');
    dir.className = 'manual-pager-dir';
    dir.textContent = direction === 'prev' ? '← 上一章' : '下一章 →';

    var title = document.createElement('span');
    title.className = 'manual-pager-title';
    title.textContent = meta.title;

    link.appendChild(dir);
    link.appendChild(title);
    return link;
  }

  function renderPagers(id) {
    var index = sections.findIndex(function (section) { return section.id === id; });
    var prev = index > 0 ? chapterMeta[index - 1] : null;
    var next = index >= 0 && index < chapterMeta.length - 1 ? chapterMeta[index + 1] : null;

    [topPager, bottomPager].forEach(function (pager) {
      if (!pager) return;
      pager.replaceChildren();
      if (!prev && !next) {
        pager.hidden = true;
        return;
      }
      if (prev) pager.appendChild(createPagerLink(prev, 'prev'));
      if (next) pager.appendChild(createPagerLink(next, 'next'));
      pager.hidden = false;
    });
  }

  function showChapter(id, options) {
    var opts = options || {};
    var next = sectionMap.get(id) || sections[0];

    if (currentSection && currentSection !== next) pauseVideos(currentSection);

    sections.forEach(function (section) {
      section.hidden = section !== next;
    });
    currentSection = next;

    tocLinks.forEach(function (link) {
      var href = link.getAttribute('href') || '';
      if (href === '#' + next.id) link.setAttribute('aria-current', 'location');
      else link.removeAttribute('aria-current');
    });

    renderPagers(next.id);

    if (opts.history === 'push') writeHash(next.id, 'push');
    else if (opts.history === 'replace') writeHash(next.id, 'replace');

    if (opts.scroll) scrollToChapterTop();
    if (opts.focus) focusChapter(next);
  }

  function navigateTo(id, moveFocus) {
    if (!sectionMap.has(id)) return;
    setMobileOpen(false);
    if (currentSection && currentSection.id === id) {
      scrollToChapterTop();
      if (moveFocus) focusChapter(sectionMap.get(id));
      return;
    }
    showChapter(id, { history: 'push', scroll: true, focus: moveFocus });
  }

  /* TOC clicks and keyboard support */
  toc.addEventListener('click', function (event) {
    var link = event.target && event.target.closest ? event.target.closest('a') : null;
    if (!link || link.parentElement !== toc) return;
    var id = idFromHash(link.getAttribute('href'));
    if (!sectionMap.has(id)) return;
    event.preventDefault();
    navigateTo(id, true);
  });

  toc.addEventListener('keydown', function (event) {
    if (!tocLinks.length) return;
    var index = tocLinks.indexOf(document.activeElement);
    if (index < 0) return;
    var nextIndex = -1;
    if (event.key === 'ArrowDown') nextIndex = (index + 1) % tocLinks.length;
    else if (event.key === 'ArrowUp') nextIndex = (index - 1 + tocLinks.length) % tocLinks.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = tocLinks.length - 1;
    if (nextIndex < 0) return;
    event.preventDefault();
    tocLinks[nextIndex].focus();
  });

  /* In-article anchor links (stage cards, actions, inline anchors) */
  article.addEventListener('click', function (event) {
    if (event.defaultPrevented) return;
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    var link = event.target && event.target.closest ? event.target.closest('a[href^="#"]') : null;
    if (!link || !article.contains(link)) return;
    if (link.closest('.manual-pager') || link.hasAttribute('data-chapter-target')) return;
    var id = idFromHash(link.getAttribute('href'));
    if (!sectionMap.has(id)) return;
    event.preventDefault();
    navigateTo(id, true);
  });

  /* Prev / next pager clicks */
  [topPager, bottomPager].forEach(function (pager) {
    if (!pager) return;
    pager.addEventListener('click', function (event) {
      var link = event.target && event.target.closest ? event.target.closest('a[data-chapter-target]') : null;
      if (!link || !pager.contains(link)) return;
      var id = link.getAttribute('data-chapter-target');
      if (!sectionMap.has(id)) return;
      event.preventDefault();
      navigateTo(id, true);
    });
  });

  /* Full-book search */
  var searchIndex = chapterMeta.map(function (meta) {
    var text = meta.section.textContent.replace(/\s+/g, ' ').trim();
    return {
      id: meta.id,
      title: meta.title,
      text: text,
      lower: text.toLowerCase()
    };
  });

  function countMatches(haystack, needle) {
    var count = 0;
    var position = 0;
    while (needle && (position = haystack.indexOf(needle, position)) !== -1) {
      count += 1;
      position += needle.length;
    }
    return count;
  }

  function createSnippet(item, needle) {
    var index = item.lower.indexOf(needle);
    var start = Math.max(0, index - 32);
    var end = Math.min(item.text.length, index + needle.length + 64);
    var before = (start > 0 ? '…' : '') + item.text.slice(start, index);
    var match = item.text.slice(index, index + needle.length);
    var after = item.text.slice(index + needle.length, end) + (end < item.text.length ? '…' : '');

    var snippet = document.createElement('span');
    snippet.className = 'manual-result-snippet';
    snippet.appendChild(document.createTextNode(before));
    var mark = document.createElement('mark');
    mark.textContent = match;
    snippet.appendChild(mark);
    snippet.appendChild(document.createTextNode(after));
    return snippet;
  }

  function renderSearch(rawValue) {
    var query = String(rawValue || '').trim().replace(/\s+/g, ' ');
    if (clearButton) clearButton.hidden = query.length === 0;
    if (searchStatus) searchStatus.textContent = '';
    if (searchResults) searchResults.replaceChildren();

    if (!query) {
      if (tocTitle) tocTitle.textContent = '目录';
      toc.hidden = false;
      if (searchResults) searchResults.hidden = true;
      return;
    }

    if (tocTitle) tocTitle.textContent = '搜索结果';
    toc.hidden = true;
    if (searchResults) searchResults.hidden = false;

    var needle = query.toLowerCase();
    var matches = [];
    searchIndex.forEach(function (item) {
      var count = countMatches(item.lower, needle);
      if (count > 0) matches.push({ item: item, count: count });
    });

    if (searchStatus) {
      searchStatus.textContent = matches.length
        ? '找到 ' + matches.length + ' 个匹配章节'
        : '没有找到匹配章节';
    }

    if (!searchResults) return;

    if (!matches.length) {
      var empty = document.createElement('div');
      empty.className = 'manual-results-empty';
      var emptyTitle = document.createElement('p');
      emptyTitle.className = 'manual-results-empty-title';
      emptyTitle.textContent = '没有找到与「' + query + '」匹配的章节。';
      var emptyHint = document.createElement('p');
      emptyHint.className = 'manual-results-empty-hint';
      emptyHint.textContent = '试试更短的关键词，或清空搜索查看全部目录。';
      empty.appendChild(emptyTitle);
      empty.appendChild(emptyHint);
      searchResults.appendChild(empty);
      return;
    }

    var list = document.createElement('ul');
    list.className = 'manual-results-list';
    matches.forEach(function (match) {
      var li = document.createElement('li');
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'manual-result';
      button.setAttribute('data-target', match.item.id);

      var title = document.createElement('span');
      title.className = 'manual-result-title';
      title.textContent = match.item.title;

      var count = document.createElement('span');
      count.className = 'manual-result-count';
      count.textContent = match.count + ' 处匹配';

      button.appendChild(title);
      button.appendChild(count);
      button.appendChild(createSnippet(match.item, needle));
      li.appendChild(button);
      list.appendChild(li);
    });
    searchResults.appendChild(list);
  }

  if (searchInput) {
    searchInput.addEventListener('input', function () {
      renderSearch(searchInput.value);
    });
    searchInput.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && searchInput.value) {
        event.preventDefault();
        searchInput.value = '';
        renderSearch('');
        searchInput.focus();
        return;
      }
      if (event.key === 'Enter' && searchResults) {
        var firstResult = searchResults.querySelector('button[data-target]');
        if (firstResult) {
          event.preventDefault();
          firstResult.click();
        }
      }
    });
  }

  if (clearButton) {
    clearButton.addEventListener('click', function () {
      if (!searchInput) return;
      searchInput.value = '';
      renderSearch('');
      searchInput.focus();
    });
  }

  if (searchResults) {
    searchResults.addEventListener('click', function (event) {
      var button = event.target && event.target.closest ? event.target.closest('button[data-target]') : null;
      if (!button || !searchResults.contains(button)) return;
      var id = button.getAttribute('data-target');
      if (!sectionMap.has(id)) return;
      navigateTo(id, true);
    });
  }

  /* Browser back / forward and hash synchronization */
  function syncFromLocation() {
    var hashId = idFromHash(window.location.hash);
    var valid = sectionMap.has(hashId);
    var targetId = valid ? hashId : sections[0].id;

    if (!currentSection || currentSection.id !== targetId) {
      showChapter(targetId, {
        history: valid ? 'none' : 'replace',
        scroll: true,
        focus: false
      });
    } else if (!valid) {
      writeHash(targetId, 'replace');
    }
  }

  window.addEventListener('hashchange', syncFromLocation);
  window.addEventListener('popstate', syncFromLocation);

  var initialHashId = idFromHash(window.location.hash);
  var initialValid = sectionMap.has(initialHashId);
  var initialId = initialValid ? initialHashId : sections[0].id;
  if (!initialValid) writeHash(initialId, 'replace');

  showChapter(initialId, { history: 'none', scroll: false, focus: false });

  if (initialValid) {
    window.requestAnimationFrame(function () { scrollToChapterTop(); });
  }
})();
