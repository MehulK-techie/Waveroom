// A steady clock. Timers in a worker keep their pace while the window is minimized or in the tray, page timers don't.
let timer = 0;
self.onmessage = (e) => {
  clearInterval(timer);
  timer = e.data > 0 ? setInterval(() => self.postMessage(0), e.data) : 0;
};
