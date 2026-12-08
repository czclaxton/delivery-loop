export function windowLifecycle(win:{show():void,showInactive?():void,hide():void,isMinimized():boolean,restore():void,focus():void},
    busy:()=>boolean,quit:()=>void,quiet=false) {
  function open() {
    // Quiet (test runs only): show without activating; never take focus.
    if (quiet && win.showInactive) { win.showInactive(); return; }
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
  function close(event:{preventDefault():void}) {
    event.preventDefault();
    if (busy()) win.hide();
    else quit();
  }
  return {open,close,quit};
}
