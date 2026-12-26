// Charts save their picture as a download, which a sandboxed frame may not start: nothing
// happens then. wolab gets the file from here instead and asks where to save it. For
// sandbox.html and every other output with scripts.
(function () {
  var files = {};
  var create = URL.createObjectURL;
  var revoke = URL.revokeObjectURL;
  URL.createObjectURL = function (object) {
    var url = create.call(URL, object);
    if (object instanceof Blob) files[url] = object;
    return url;
  };
  URL.revokeObjectURL = function (url) {
    delete files[url];
    revoke.call(URL, url);
  };

  function send(file, name) {
    parent.postMessage({ __adeViz: true, type: "save", file: file, name: name || "" }, "*");
  }

  /** Whether the link leads to a file of this page. */
  function save(link) {
    var name = link.download;
    if (files[link.href]) send(files[link.href], name);
    else if (/^data:/.test(link.href)) fetch(link.href).then(function (r) { return r.blob(); }).then(function (file) { send(file, name); });
    else return false;
    return true;
  }

  document.addEventListener("click", function (e) {
    var target = e.composedPath()[0];
    var link = target.closest && target.closest("a[download]");
    if (!link) return;
    e.preventDefault();
    // Vega draws the picture only now, and gives the link its address when it is done.
    var before = link.getAttribute("href");
    var tries = 100;
    (function wait() {
      if (save(link)) link.setAttribute("href", before);
      else if (tries--) setTimeout(wait, 50);
    })();
  }, true);

  // Links that are not on the page, only made to be clicked by a script.
  HTMLAnchorElement.prototype.click = function () {
    if (this.isConnected || !this.download || !save(this)) HTMLElement.prototype.click.call(this);
  };
  HTMLAnchorElement.prototype.dispatchEvent = function (e) {
    if (e.type === "click" && !this.isConnected && this.download && save(this)) return true;
    return EventTarget.prototype.dispatchEvent.call(this, e);
  };

  // Bokeh asks for a name first, which a sandboxed frame may not do either.
  window.prompt = function (text, value) {
    return value === undefined ? null : value;
  };

  window.wolabSave = send;
})();
