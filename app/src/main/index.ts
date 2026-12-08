import {app,BrowserWindow,dialog,ipcMain,Menu,protocol,session,Tray} from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import {HelperHost} from './helper-host';
import {readSettings} from './settings.mjs';
import {listNotes} from './notes/index.mjs';
import {openRecordedNote} from './notes/note-opens.mjs';
import {observeRepositoryOpens} from './qualification-io.mjs';
import {validateWire} from '../shared/wire.mjs';
import {windowLifecycle} from './window-lifecycle';
import {sweepRetained} from './recovery.mjs';
import {importGateExit} from './gate-import.mjs';

import {startupFailure,windowCheck} from './startup.mjs';

const entry='app://deliveryloop/index.html';
const qualify=process.env.DELIVERY_LOOP_QUALIFY==='1';
const repoOpens=qualify ? observeRepositoryOpens():()=>0;
protocol.registerSchemesAsPrivileged([{scheme:'app',privileges:{standard:true,secure:true,supportFetchAPI:true,corsEnabled:true}}]);
if (!app.requestSingleInstanceLock()) app.exit();
else {
  let win:BrowserWindow, host:HelperHost, tray:Tray, quitting=false, title='Delivery Loop';
  let actions:ReturnType<typeof windowLifecycle>;
  function menu() {
    if (!tray) return;
    const n=host?.snapshot().pending.length ?? 0;
    tray.setToolTip('Delivery Loop · '+n+' waiting');
    tray.setContextMenu(Menu.buildFromTemplate([{label:'Open',click:actions.open},
      {label:'Quit (cancels '+n+' waiting)',click:actions.quit}]));
  }
  app.on('second-instance',()=>actions?.open());
  app.on('before-quit',event=>{
    event.preventDefault();
    if (quitting) return;
    quitting=true;
    Promise.resolve(host?.quit()).then(verified=>{
      if (verified===false) {quitting=false; actions.open();}
      else app.exit(0);
    },()=>{if (!host || !host.hasJob()) app.exit(1); else {quitting=false; actions.open();}});
  });
  app.whenReady().then(async()=>{
    const base=app.getPath('userData');
    if (qualify && process.env.DELIVERY_LOOP_GATE==='1' && process.env.DELIVERY_LOOP_GATE_IMPORT)
      await importGateExit(base,process.env.DELIVERY_LOOP_GATE_IMPORT);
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
    Menu.setApplicationMenu(null);
    win=new BrowserWindow({width:900,height:700,minWidth:560,minHeight:440,title,
      autoHideMenuBar:true,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,webviewTag:false,
        preload:path.join(__dirname,'preload.js')}});
    win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
    win.webContents.on('will-navigate',e=>e.preventDefault());
    win.webContents.on('will-frame-navigate',e=>e.preventDefault());
    win.webContents.on('will-redirect',e=>e.preventDefault());
    win.on('page-title-updated',e=>{e.preventDefault();win.setTitle(title);});
    const native=await import('../shared/windows-process.mjs');
    host=new HelperHost(base,qualify,rev=>{
      const frame={v:1,rev};
      if (!win.isDestroyed() && !win.webContents.isCrashed() && validateWire('state.changed',frame).ok)
        win.webContents.send('state.changed',frame);
      menu();
    },message=>{title=message?'Delivery Loop · '+message:'Delivery Loop'; if (!win.isDestroyed()) win.setTitle(title);},
    Object.keys(settings.roots).length>0,repoOpens,frame=>{
      if (!win.isDestroyed() && !win.webContents.isCrashed() && validateWire('talk.delta',frame).ok)
        win.webContents.send('talk.delta',frame);
    },{mainIdentity:()=>native.identity(process.pid),sweep:async previous=>sweepRetained(previous,native.inspectRetained)});
    actions=windowLifecycle(win,()=>quitting || host.busy(),()=>app.quit());
    if (qualify) Object.defineProperty(globalThis,'__dlQualify',{value:Object.freeze({...host.qualification(),
      trayOpen:actions.open,trayQuit:actions.quit,windowClose:()=>win.close()})});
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
    invoke('notes.list',()=>{
      if (host.isStopping) return {v:1,...host.snapshot().notes,rev:host.rev};
      return listing ??= listNotes(settings).then(rows=>host.updateNotes(rows)).finally(()=>{listing=undefined;});
    });
    invoke('note.open',async ({noteId})=>{
      if (host.isStopping) return {v:1,status:'unavailable'};
      try {return {v:1,...await openRecordedNote(base,noteId,settings)};}
      catch {return {v:1,status:'unavailable'};}
    });
    invoke('talk.send',f=>({v:1,status:host.talkSend(f.text)}));
    invoke('talk.stop',()=>({v:1,status:host.talkStop()}));
    invoke('check.run',f=>({v:1,status:host.run(f.engine)}));
    invoke('request.decide',async f=>({v:1,status:await host.decide(f.ticket,f.optionId)}));
    win.on('close',actions.close);
    win.webContents.on('render-process-gone',()=>{
      if (!quitting && !win.isDestroyed()) void win.loadURL(entry);
    });
    tray=new Tray(app.isPackaged ? path.join(process.resourcesPath,'tray.ico') : path.join(app.getAppPath(),'assets','tray.ico'));
    tray.on('click',actions.open); menu();
    // The packaged window driver attaches to the blank window before loading the
    // production entry. Window-only qualification requires no engine preflight.
    if (windowCheck(qualify,process.env.DELIVERY_LOOP_WINDOW_CHECK)) {
      await win.loadURL('about:blank');
    } else {
      await win.loadURL(entry);
      void host.start();
    }
  }).catch(error=>startupFailure(error,(title,text)=>dialog.showErrorBox(title,text),code=>app.exit(code)));
}
