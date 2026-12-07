export function windowLifecycle(win:{show():void,hide():void,isMinimized():boolean,restore():void,focus():void},
    busy:()=>boolean,quit:()=>void) {
  function open() {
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
