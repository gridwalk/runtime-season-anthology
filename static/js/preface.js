// The preface on the water. The ship sets its text in the lines of the water's
// grid (see ship/src/lines.js), so this script sends it there when the ship is
// up: the title, the name, and then each paragraph.
(function () {
  var frame = document.querySelector('.ship-backdrop');
  var article = document.querySelector('.artwork-info[data-preface]');
  if (!frame || !article) return;
  var text = article.querySelector('.artwork-work').content.querySelector('.artwork-text').cloneNode(true);
  text.querySelectorAll('br').forEach(function (br) { br.replaceWith(' '); });
  var blocks = Array.prototype.map.call(text.querySelectorAll('h2, p'), function (block) { return block.textContent; });
  blocks.splice(1, 0, article.querySelector('.artwork-name').textContent);

  window.addEventListener('message', function onReady(event) {
    if (event.origin !== window.location.origin || event.source !== frame.contentWindow) return;
    if (!event.data || event.data.type !== 'ship:ready') return;
    window.removeEventListener('message', onReady);
    frame.contentWindow.postMessage({ type: 'ship:preface', blocks: blocks }, window.location.origin);
  });
})();
