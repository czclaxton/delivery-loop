import {app,BrowserWindow,ipcMain,Menu,nativeImage,protocol,session,Tray} from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import {HelperHost} from './helper-host';
import {readSettings} from './settings.mjs';
import {listNotes} from './notes/index.mjs';
import {openRecordedNote} from './notes/note-opens.mjs';
import {observeRepositoryOpens} from './qualification-io.mjs';
import {validateWire} from '../shared/wire.mjs';

const entry='app://deliveryloop/index.html';
const qualify=process.env.DELIVERY_LOOP_QUALIFY==='1';
const repoOpens=qualify ? observeRepositoryOpens():()=>0;
protocol.registerSchemesAsPrivileged([{scheme:'app',privileges:{standard:true,secure:true,supportFetchAPI:true,corsEnabled:true}}]);
if (!app.requestSingleInstanceLock()) app.exit();
else {
  let win:BrowserWindow, host:HelperHost, tray:Tray, quitting=false, title='Delivery Loop';
  function open() { if (win) {win.show(); if (win.isMinimized()) win.restore(); win.focus();} }
  function menu() {
    if (!tray) return;
    const n=host?.snapshot().pending.length ?? 0;
    tray.setToolTip('Delivery Loop · '+n+' waiting');
    tray.setContextMenu(Menu.buildFromTemplate([{label:'Open',click:open},
      {label:'Quit (cancels '+n+' waiting)',click:()=>app.quit()}]));
  }
  app.on('second-instance',open);
  app.on('before-quit',event=>{
    event.preventDefault();
    if (quitting) return;
    quitting=true;
    Promise.resolve(host?.quit()).then(()=>app.exit(0),()=>app.exit(1));
  });
  app.whenReady().then(async()=>{
    const base=app.getPath('userData');
    const settings=await readSettings(base);
    const assets=path.join(__dirname,'../renderer');
    const files=new Map<string,{file:string,mime:string}>();
    files.set('/index.html',{file:path.join(assets,'index.html'),mime:'text/html; charset=utf-8'});
    for (const name of await fs.readdir(path.join(assets,'assets'))) {
      const mime={'.css':'text/css','.js':'text/javascript'}[path.extname(name)];
      if (mime) files.set('/assets/'+name,{file:path.join(assets,'assets',name),mime});
    }
    protocol.handle('app',async request=>{
      const url=new URL(request.url);
      const file=files.get(url.pathname);
      if (request.method!=='GET' || url.host!=='deliveryloop' || url.username || url.password || !file) return new Response(null,{status:404});
      return new Response(await fs.readFile(file.file),{headers:{'Content-Type':file.mime,
        'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'",
        'X-Content-Type-Options':'nosniff'}});
    });
    session.defaultSession.setPermissionRequestHandler((_wc,_perm,callback)=>callback(false));
    session.defaultSession.setPermissionCheckHandler(()=>false);
    win=new BrowserWindow({width:900,height:700,minWidth:560,minHeight:440,title,
      autoHideMenuBar:true,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,webviewTag:false,
        preload:path.join(__dirname,'preload.js')}});
    win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
    win.webContents.on('will-navigate',e=>e.preventDefault());
    win.webContents.on('will-frame-navigate',e=>e.preventDefault());
    win.webContents.on('will-redirect',e=>e.preventDefault());
    win.on('page-title-updated',e=>{e.preventDefault();win.setTitle(title);});
    host=new HelperHost(base,qualify,rev=>{
      const frame={v:1,rev};
      if (!win.isDestroyed() && validateWire('state.changed',frame).ok) win.webContents.send('state.changed',frame);
      menu();
    },message=>{title='Delivery Loop · '+message; if (!win.isDestroyed()) win.setTitle(title);},
    Object.keys(settings.roots).length>0,repoOpens,frame=>{
      if (!win.isDestroyed() && validateWire('talk.delta',frame).ok) win.webContents.send('talk.delta',frame);
    });
    if (qualify) Object.defineProperty(globalThis,'__dlQualify',{value:host.qualification()});
    const invoke=(channel:string,handler:(message:any)=>any)=>{
      ipcMain.handle(channel,async(e,payload,...extra)=>{
        if (extra.length || win.isDestroyed() || !e.senderFrame || e.sender!==win.webContents || e.senderFrame!==e.sender.mainFrame ||
            e.senderFrame.url!==entry || !validateWire(channel,payload).ok) throw Error('invalid-invocation');
        const reply=await handler(payload);
        if (!validateWire(channel+'.reply',reply).ok) throw Error('invalid-reply');
        return reply;
      });
    };
    invoke('state.get',()=>host.snapshot());
    // Concurrent tab entries share discovery and publish one coherent revision.
    let listing:Promise<ReturnType<HelperHost['updateNotes']>>;
    invoke('notes.list',()=>listing ??= listNotes(settings).then(rows=>host.updateNotes(rows))
      .finally(()=>{listing=undefined;}));
    invoke('note.open',async ({noteId})=>{
      try {return {v:1,...await openRecordedNote(base,noteId,settings)};}
      catch {return {v:1,status:'unavailable'};}
    });
    invoke('talk.send',f=>({v:1,status:host.talkSend(f.text)}));
    invoke('talk.stop',()=>({v:1,status:host.talkStop()}));
    invoke('check.run',f=>({v:1,status:host.run(f.engine)}));
    invoke('request.decide',async f=>({v:1,status:await host.decide(f.ticket,f.optionId)}));
    win.on('close',e=>{if (!quitting && host.busy()) {e.preventDefault(); win.hide();} else if (!quitting) {e.preventDefault();app.quit();}});
    const icon=Buffer.alloc(16*16*4);
    for (let y=2;y<14;y++) for (let x=2;x<14;x++)
      if (x<5 || y>10 || (x>7 && y<5)) icon.writeUInt32LE(0xff438eaf,(y*16+x)*4);
    tray=new Tray(nativeImage.createFromBitmap(icon,{width:16,height:16}));
    tray.on('click',open); menu();
    // The packaged window driver attaches to the blank window before loading the
    // production entry. Window-only qualification requires no engine preflight.
    if (process.env.DELIVERY_LOOP_WINDOW_CHECK==='1') {
      await win.loadURL('about:blank');
    } else {
      await win.loadURL(entry);
      void host.start();
    }
  }).catch(()=>app.exit(1));
}
