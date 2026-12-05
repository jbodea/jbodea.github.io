// scripts/paper-sheet.js — Detail sheet for papers and projects on the homepage.
//
// Each paper or project shows only its picture, title and badges. Clicking one opens this
// sheet with the rest: summary, authors and links. Without this script each one is still a
// plain link to its own page.
(function () {
  'use strict';

  if (!window.HTMLDialogElement || !document.querySelector('.page .paper-tile')) return;

  const dialog = document.createElement('dialog');
  dialog.className = 'paper-sheet';
  dialog.setAttribute('aria-labelledby', 'paper-sheet-title');
  dialog.innerHTML =
    '<div class="paper-sheet-card">' +
      '<button class="paper-sheet-close" type="button" aria-label="Close">' +
        // Font Awesome Free 6.5.1 "xmark" (CC BY 4.0), as elsewhere on the site.
        '<svg class="icon" viewBox="0 0 384 512" aria-hidden="true"><path d="M342.6 150.6c12.5-12.5 12.5-32.8 0-45.3s-32.8-12.5-45.3 0L192 210.7 86.6 105.4c-12.5-12.5-32.8-12.5-45.3 0s-12.5 32.8 0 45.3L146.7 256 41.4 361.4c-12.5 12.5-12.5 32.8 0 45.3s32.8 12.5 45.3 0L192 301.3 297.4 406.6c12.5 12.5 32.8 12.5 45.3 0s12.5-32.8 0-45.3L237.3 256 342.6 150.6z"/></svg>' +
      '</button>' +
      '<div class="paper-sheet-image"></div>' +
      '<div class="paper-sheet-body"></div>' +
    '</div>';
  document.body.appendChild(dialog);

  const picture = dialog.querySelector('.paper-sheet-image');
  const body = dialog.querySelector('.paper-sheet-body');

  // Font Awesome Free 6.5.1 "play" (CC BY 4.0).
  const PLAY_ICON = '<svg class="icon" viewBox="0 0 384 512" aria-hidden="true"><path d="M73 39c-14.8-9.1-33.4-9.4-48.5-.9S0 62.6 0 80V432c0 17.4 9.4 33.4 24.5 41.9s33.7 8.1 48.5-.9L361 297c14.3-8.7 23-24.2 23-41s-8.7-32.2-23-41L73 39z"/></svg>';

  // A tile can carry a demo video: data-video on its <img>, with data-poster for the still.
  // Nothing downloads until the visitor presses play. Desktop Chrome draws no play button
  // over a poster, so until the video starts the whole frame is one.
  function buildVideo(img) {
    const frame = document.createElement('div');
    frame.className = 'paper-sheet-video';

    const video = document.createElement('video');
    video.playsInline = true;
    video.preload = 'none';
    video.poster = img.dataset.poster || img.currentSrc || img.src;
    video.setAttribute('aria-label', img.alt + ' demo video');
    const source = document.createElement('source');
    source.src = img.dataset.video;
    source.type = 'video/mp4';
    video.appendChild(source);

    const play = document.createElement('button');
    play.type = 'button';
    play.className = 'paper-sheet-play';
    play.setAttribute('aria-label', 'Play the ' + img.alt + ' demo video');
    play.innerHTML = '<span class="paper-sheet-play-disc">' + PLAY_ICON + '</span>';
    play.addEventListener('click', function () {
      play.remove();
      video.controls = true;
      video.focus();
      const started = video.play();
      if (started) started.catch(function () {});   // if the browser refuses, the controls are there
    });

    frame.appendChild(video);
    frame.appendChild(play);
    return frame;
  }

  // The pond backdrop, when it is running, splashes as a sheet opens and dims its pictures.
  function tellPond(name, detail) {
    window.dispatchEvent(new CustomEvent(name, { detail: detail }));
  }

  function open(tile) {
    const img = tile.querySelector('.paper-tile-image img');
    const content = tile.querySelector('.paper-tile-content');
    if (!content) return;

    picture.replaceChildren();
    if (img && img.dataset.video) {
      picture.appendChild(buildVideo(img));
    } else if (img) {
      const copy = new Image();
      // A tile can show a cropped thumbnail and name the whole figure in data-full.
      copy.src = img.dataset.full || img.currentSrc || img.src;
      copy.alt = img.alt;
      picture.appendChild(copy);
    }
    picture.hidden = !img;

    body.replaceChildren();
    for (let i = 0; i < content.children.length; i++) {
      body.appendChild(content.children[i].cloneNode(true));
    }
    const title = body.querySelector('.paper-tile-title');
    if (title) title.id = 'paper-sheet-title';

    dialog.showModal();
    dialog.scrollTop = 0;

    const frame = tile.querySelector('.paper-tile-image') || tile;
    const box = frame.getBoundingClientRect();
    tellPond('pond:splash', { x: box.left + box.width / 2, y: box.top + box.height / 2 });
    tellPond('pond:dim', { on: true });
  }

  dialog.addEventListener('close', function () {
    const video = picture.querySelector('video');
    if (video) video.pause();
    tellPond('pond:dim', { on: false });
  });
  dialog.querySelector('.paper-sheet-close').addEventListener('click', function () { dialog.close(); });
  // A click that lands on the dialog itself, not on anything inside it, is a click on the backdrop.
  dialog.addEventListener('click', function (event) { if (event.target === dialog) dialog.close(); });

  document.addEventListener('click', function (event) {
    if (!(event.target instanceof Element)) return;
    const tile = event.target.closest('.page .paper-tile');
    if (!tile) return;
    // Leave new-tab and other modified clicks to the link underneath.
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    open(tile);
  });
})();
