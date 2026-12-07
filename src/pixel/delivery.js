// One identity event per provider/run. Keep pending bodies only in page memory.
function sendIdentityWithReceipt(url, body, id) {
  var finished = false, attempts = 0, timer;
  function cleanup() {
    finished = true;
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', hidden);
  }
  function beacon() {
    if (finished) return;
    cleanup();
    try { if (navigator.sendBeacon(url, new Blob([body], {type:'text/plain'}))) return; } catch (_) {}
    // A refused beacon never entered the browser queue.
    try { window.fetch(url, {method:'POST', body:body, keepalive:true, credentials:'omit'}).catch(function(){}); } catch (_) {}
  }
  function hidden() { if (document.visibilityState === 'hidden') beacon(); }
  function attempt() {
    if (finished) return;
    var current = ++attempts;
    function retry() {
      if (finished || current !== attempts) return;
      clearTimeout(timer);
      if (attempts === 2) beacon();
      else attempt();
    }
    timer = setTimeout(retry, 4000);
    try {
      window.fetch(url, {method:'POST', body:body, keepalive:true, credentials:'omit'})
        .then(function(response) {
          if (!response.ok) throw Error();
          return response.text();
        }).then(function(receipt) {
          if (receipt === id) cleanup();
          else retry();
        }, retry);
    } catch (_) { retry(); }
  }
  document.addEventListener('visibilitychange', hidden);
  if (document.visibilityState === 'hidden') beacon();
  else attempt();
}
