// The workspace — the screen you live in. Machines as chips across the top
// (one tap to jump boxes), the current box's projects always in sight (a
// sidebar on wide screens, a chip strip on phones), terminal filling the
// rest. Layout mirrors the web dashboard's always-visible sidebar instead of
// v1's list → list → terminal drill-down.
//
// The terminal is the only view (the 💬 chat view was removed 2026-12): the
// live tmux pane in a WebView (static/term.html does swipe-scroll, long-press
// select, links, text size), with the things a phone can't do inside a
// terminal on the bar above it. The Claude transcript is still polled — not
// drawn — for 🔊 read-aloud, 📄 Reply and the "Claude isn't running" banner.
import { ElementType, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert, Keyboard, KeyboardAvoidingView, Linking, Modal, Platform, Pressable,
  ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View,
} from 'react-native';
import { router, Stack, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { WebView } from 'react-native-webview';
import * as Clipboard from 'expo-clipboard';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import * as ImagePicker from 'expo-image-picker';
import * as SecureStore from 'expo-secure-store';
import * as Speech from 'expo-speech';
import { setAudioModeAsync } from 'expo-audio';
import {
  ApiError, browseDir, BrowseEntry, ChatMsg as ChatMsgT, ChatStatus as ChatStatusT,
  claudeTranscript, createProject, deleteProject,
  getProjects, moveProject, Project, setProjectHidden, termBuffer, termCapture,
  termKey, termMouse, termPaste, termUrl, uploadFile,
} from '@/lib/api';
import { Box, loadBoxes, tokenAlive } from '@/lib/boxes';
import { C } from '@/lib/theme';
import { DropEvent, TCDropZone } from '../../modules/tc-dropzone';

const KEYS: Array<{ label: string; key: string; wide?: boolean }> = [
  { label: '↑', key: 'up' }, { label: '↓', key: 'down' },
  { label: '←', key: 'left' }, { label: '→', key: 'right' },
  { label: 'Esc', key: 'esc' }, { label: '⇥', key: 'tab' },
  { label: '⇧⇥', key: 'btab', wide: true },
  { label: '^C', key: 'ctrl-c' }, { label: '⏎', key: 'enter' },
];

export default function Workspace() {
  const params = useLocalSearchParams<{ box?: string; project?: string }>();
  const [boxes, setBoxes] = useState<Box[]>([]);
  const [boxId, setBoxId] = useState<string | undefined>(params.box);
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectsRoot, setProjectsRoot] = useState('');
  const [projectId, setProjectId] = useState<string | undefined>(params.project);
  const [status, setStatus] = useState<'connecting' | 'up' | 'down'>('connecting');
  const [showHidden, setShowHidden] = useState(false);
  const [copied, setCopied] = useState(false);
  const [dictating, setDictating] = useState(false);
  const [dictText, setDictText] = useState('');
  const [kbUp, setKbUp] = useState(false);
  // phones: the dictation strip docked on the keyboard (see stripEl)
  const [stripText, setStripText] = useState('');
  const [stripFocus, setStripFocus] = useState(false);
  const stripRef = useRef<TextInput>(null);
  useEffect(() => {
    const ios = Platform.OS === 'ios';
    const show = Keyboard.addListener(
      ios ? 'keyboardWillShow' : 'keyboardDidShow', () => setKbUp(true));
    const hide = Keyboard.addListener(
      ios ? 'keyboardWillHide' : 'keyboardDidHide', () => setKbUp(false));
    return () => { show.remove(); hide.remove(); };
  }, []);
  const web = useRef<WebView>(null);
  const lastSel = useRef('');
  const lastSelAt = useRef(0);      // when it arrived — Copy only trusts fresh
  const wide = useWindowDimensions().width >= 700;

  const box = boxes.find((b) => b.id === boxId);
  const project = projects.find((p) => p.id === projectId);
  // Tabs tidy themselves: one whose session nobody has used for IDLE_DAYS
  // (or that has no session at all) folds into the 💤 group; opening it
  // brings it straight back. Needs a server that reports last_active —
  // against an older one nothing ever folds.
  const IDLE_DAYS = 3;
  const [showIdle, setShowIdle] = useState(false);
  const [opensV, setOpensV] = useState(0);
  const opens = useRef<Record<string, Record<string, number>>>({});
  const nowS = Date.now() / 1000;
  const isIdle = (p: Project) =>
    p.last_active !== undefined && !p.builtin && p.id !== projectId &&
    (p.last_active === null || nowS - p.last_active > IDLE_DAYS * 86400);
  const shown = projects.filter((p) => !p.hidden && !isIdle(p));
  const idle = projects.filter((p) => !p.hidden && isIdle(p));
  const hidden = projects.filter((p) => p.hidden);
  // phones: most-opened tabs first (counted per device), so the ones you
  // live in are the first few chips; ties keep the box's own order. Wide
  // screens show the whole list anyway and keep that order.
  const visible = useMemo(() => {
    if (wide) return shown;
    const n = opens.current[boxId ?? ''] ?? {};
    return shown.map((p, i) => ({ p, i }))
      .sort((a, b) => (n[b.p.id] ?? 0) - (n[a.p.id] ?? 0) || a.i - b.i)
      .map((x) => x.p);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projects, projectId, wide, boxId, opensV]);
  // NOTE: no kept-alive webview pool here — tried it for instant tab
  // switching and it backfired: iOS suspends hidden WebViews (wedged app on
  // re-show), and the extra tmux clients from other devices shrank every
  // session to the smallest screen. One live terminal at a time; the asset
  // cache keeps switches cheap.

  // sidebar/tab zoom for big monitors — 5 steps, persisted per device
  const ZOOMS = [0.85, 1, 1.15, 1.35, 1.6];
  const [zoomI, setZoomI] = useState(1);
  useEffect(() => {
    void SecureStore.getItemAsync('tc.tabZoom').then((r) => {
      const i = r ? parseInt(r, 10) : NaN;
      if (!Number.isNaN(i) && i >= 0 && i < ZOOMS.length) setZoomI(i);
    });
  }, []);
  const bumpZoom = (d: number) => {
    const i = Math.max(0, Math.min(ZOOMS.length - 1, zoomI + d));
    setZoomI(i);
    void SecureStore.setItemAsync('tc.tabZoom', String(i));
  };
  const Z = ZOOMS[zoomI];

  // dynamic tab spacing: rows stretch to fill the sidebar, redistributing
  // when tabs are hidden/added — clamped so few tabs don't balloon and many
  // tabs still scroll
  const [sideH, setSideH] = useState(0);

  // last-opened project per box — switching machines (or relaunching the
  // app) drops you back on the tab you left, not the first one
  const lastByBox = useRef<Record<string, string>>({});
  const [prefsReady, setPrefsReady] = useState(false);
  useEffect(() => {
    void SecureStore.getItemAsync('tc.lastProjects').then((raw) => {
      if (raw) { try { lastByBox.current = JSON.parse(raw); } catch { /* fresh */ } }
      setPrefsReady(true);
    });
    void SecureStore.getItemAsync('tc.opens').then((raw) => {
      if (raw) { try { opens.current = JSON.parse(raw); setOpensV((v) => v + 1); } catch { /* fresh */ } }
    });
  }, []);
  useEffect(() => {
    if (!boxId || !projectId) return;
    lastByBox.current[boxId] = projectId;
    void SecureStore.setItemAsync('tc.lastProjects', JSON.stringify(lastByBox.current));
    // count the open for the phone's most-used ordering; halve everything
    // once a tab reaches 40 so old habits fade
    const n = (opens.current[boxId] ??= {});
    n[projectId] = (n[projectId] ?? 0) + 1;
    if (n[projectId] >= 40) for (const k of Object.keys(n)) n[k] = n[k] / 2;
    void SecureStore.setItemAsync('tc.opens', JSON.stringify(opens.current));
    setOpensV((v) => v + 1);
  }, [boxId, projectId]);

  useFocusEffect(useCallback(() => {
    void loadBoxes().then((bs) => {
      setBoxes(bs);
      if (!boxId && bs.length) setBoxId(bs[0].id);
    });
  }, [boxId]));

  // box-switch speedups: keep every box's last-known project list and every
  // tab's transcript state in memory. Switching renders the cached view instantly
  // and refreshes in the background instead of tearing down to "Loading…".
  const projCache = useRef<Record<string, Project[]>>({});
  const chatCache = useRef<Record<string,
    { msgs: ChatMsgT[]; since: string; avail: boolean | null;
      status?: ChatStatusT }>>({});

  // built-in 🖥 Shell tabs: _shell is always listed; _shell2, _shell3… exist
  // while their tmux session does. Opening one = selecting an id the server
  // hasn't listed yet (term.sh creates the session on attach), so the list
  // merge below keeps the current shell alive until the next poll sees it.
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;
  const shellN = (id: string) => {
    const m = /^_shell(\d+)?$/.exec(id);
    return m ? parseInt(m[1] ?? '1', 10) : 0;
  };
  const shellProject = (id: string): Project => ({
    id, name: `🖥 Shell${shellN(id) > 1 ? ` ${shellN(id)}` : ''}`, dir: '~', builtin: true,
  });
  const openNewShell = () => {
    const n = Math.max(1, ...projects.map((p) => shellN(p.id))) + 1;
    const id = `_shell${n}`;
    setProjects((cur) => cur.some((p) => p.id === id) ? cur : [...cur, shellProject(id)]);
    setStatus('connecting');
    setProjectId(id);
  };

  const loadProjects = useCallback(() => {
    if (!box) return Promise.resolve();
    const bid = box.id;
    return getProjects(box).then((d) => {
      if (!Array.isArray(d.projects)) return;   // gate page / odd server reply
      const cur0 = projectIdRef.current;
      if (cur0 && shellN(cur0) > 1 && !d.projects.some((p) => p.id === cur0)) {
        d.projects = [...d.projects, shellProject(cur0)];
      }
      projCache.current[bid] = d.projects;
      setProjects(d.projects);
      setProjectsRoot(d.projects_root ?? '');
      setProjectId((cur) => {
        if (cur && d.projects.some((p) => p.id === cur)) return cur;
        const remembered = lastByBox.current[bid];
        if (remembered && d.projects.some((p) => p.id === remembered)) return remembered;
        return d.projects.find((p) => !p.hidden)?.id;
      });
    }).catch(() => { /* poll again; terminal itself shows real failures */ });
  }, [box?.id, box?.token]);

  // load (and lightly poll) the selected box's projects
  useEffect(() => {
    if (!box || !prefsReady) return;
    void loadProjects();
    const t = setInterval(() => void loadProjects(), 15000);
    return () => clearInterval(t);
  }, [loadProjects, prefsReady]);

  // warm the OTHER boxes' project lists in the background so a first switch
  // has data waiting (the Pis are an ocean away — hide the RTT, don't pay it)
  const boxesKey = boxes.map((b) => b.id).join(',');
  useEffect(() => {
    if (!boxes.length) return;
    const warm = () => boxes.forEach((b) => {
      if (b.id !== boxId && tokenAlive(b)) {
        void getProjects(b)
          .then((d) => { projCache.current[b.id] = d.projects; })
          .catch(() => { /* offline box — nothing to warm */ });
      }
    });
    warm();
    const t = setInterval(warm, 60000);
    return () => clearInterval(t);
  }, [boxesKey, boxId]);

  // The tab's Claude conversation, read from the transcript file Claude Code
  // already writes on the server (incremental: only new bytes). Nothing draws
  // it — it feeds 🔊 read-aloud and 📄 Reply with Claude's own words, and its
  // status says when the tab has dropped back to a shell. Tabs with no
  // transcript (ssh boxes, plain shells) simply don't get those buttons.
  const [chatMsgs, setChatMsgs] = useState<ChatMsgT[]>([]);
  const [chatAvail, setChatAvail] = useState<boolean | null>(null);
  // session status (atShell); ref mirrors state so cache writes always see
  // the latest
  const [chatStatus, setChatStatus] = useState<ChatStatusT>({});
  const chatStat = useRef<ChatStatusT>({});
  const chatSince = useRef('');
  // out-of-band refresh — ▶ Resume shouldn't wait out the poll
  const pullNow = useRef<() => void>(() => {});
  useEffect(() => {
    // connection status (the dot) is the terminal WebView's business, not
    // this poll's
    if (!box || !projectId) return;
    const b = box, pid = projectId;
    const key = `${b.id}:${pid}`;
    // seed from cache: revisiting a tab shows its conversation immediately
    // and the poll catches up incrementally from the saved cursor. Keyed on
    // projectId (not the project object) so the first pull races the
    // project-list fetch after a box switch instead of queuing behind it.
    const cached = chatCache.current[key];
    setChatMsgs(cached?.msgs ?? []);
    setChatAvail(cached?.avail ?? null);
    chatStat.current = cached?.status ?? {};
    setChatStatus(chatStat.current);
    chatSince.current = cached?.since ?? '';
    let live = true;
    const pull = async () => {
      try {
        const r = await claudeTranscript(b, pid, chatSince.current);
        if (!live) return;
        if (r.session === null) {
          setChatAvail(false);
          chatCache.current[key] = { msgs: [], since: '', avail: false };
          return;
        }
        setChatAvail(true);
        const first = chatSince.current === '';
        chatSince.current = `${r.session}:${r.offset}`;
        // merge status: an incremental pull with no news sends {} — keep the
        // last-known values; a reset (new/cleared session) starts over
        const st = r.status ?? {};
        chatStat.current = (first || r.reset) ? st
          : { ...chatStat.current, ...st };
        setChatStatus(chatStat.current);
        if (r.messages.length || r.reset) {
          // auto-speak: voice each newly-arrived reply, never the backlog a
          // first load / session reset brings in
          if (!first && !r.reset && autoSpeakRef.current) {
            const said = r.messages
              .filter((m) => m.role === 'assistant' || m.role === 'summary')
              .map((m) => m.text).join('. ');
            if (said) speakText(said);
          }
          setChatMsgs((cur) => {
            const next = (first || r.reset) ? r.messages : [...cur, ...r.messages];
            chatCache.current[key] = { msgs: next, since: chatSince.current,
              avail: true, status: chatStat.current };
            return next;
          });
        } else {
          const c = chatCache.current[key];
          chatCache.current[key] = {
            msgs: c?.msgs ?? [], since: chatSince.current, avail: true,
            status: chatStat.current,
          };
        }
      } catch (e) {
        if (!live) return;
        // 404 = older server without the endpoint — no transcript features
        if (e instanceof ApiError && e.status === 404) setChatAvail(false);
      }
    };
    void pull();
    pullNow.current = () => void pull();
    const t = setInterval(() => void pull(), 4000);
    // leaving the tab shuts the narrator up mid-sentence
    return () => { live = false; clearInterval(t); Speech.stop(); setSpeaking(false); };
  }, [box?.id, box?.token, projectId]);

  // 🔊 read replies aloud on THIS device (AVSpeechSynthesizer — the phone
  // talks, not the server). Tap = speak/stop the latest reply; long-press
  // arms auto-speak, reading each new reply as it lands. Ref mirrors the
  // toggle so the poll closure sees the current value.
  const [speaking, setSpeaking] = useState(false);
  const [autoSpeak, setAutoSpeak] = useState(false);
  const autoSpeakRef = useRef(false);
  useEffect(() => {
    void SecureStore.getItemAsync('tc.autoSpeak').then((r) => {
      autoSpeakRef.current = r === '1';
      setAutoSpeak(r === '1');
    });
    // AVSpeechSynthesizer is muted by the iPhone silent switch under the
    // default audio session — opt into playback so 🔊 works regardless
    void setAudioModeAsync({ playsInSilentMode: true }).catch(() => {});
  }, []);
  const speakText = useCallback((raw: string) => {
    // markdown reads terribly aloud — drop the syntax, keep the words
    const t = raw
      .replace(/```[\s\S]*?```/g, ' code block. ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]*>/g, ' ')
      .replace(/^\s*\|[\s:|-]+\|\s*$/gm, ' ')
      .replace(/`([^`]*)`/g, '$1')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/[*_#>|]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!t) return;
    Speech.stop();
    setSpeaking(true);
    Speech.speak(t, {
      onDone: () => setSpeaking(false),
      onStopped: () => setSpeaking(false),
      onError: () => setSpeaking(false),
    });
  }, []);
  const speakLatest = () => {
    if (speaking) { Speech.stop(); setSpeaking(false); return; }
    const t = [...chatMsgs].reverse().find((m) => m.role === 'assistant')?.text;
    if (t) speakText(t);
  };
  // terminal view: 📄 Reply copies Claude's latest answer as it was written
  // (flowing text from the transcript) — a screen copy has a line break and
  // an indent at every wrapped line
  const [replyCopied, setReplyCopied] = useState(false);
  const copyReply = async () => {
    const t = [...chatMsgs].reverse().find((m) => m.role === 'assistant')?.text ?? '';
    if (!t) return;
    await Clipboard.setStringAsync(t.replace(/\s+$/, ''));
    setReplyCopied(true);
    setTimeout(() => setReplyCopied(false), 1500);
  };
  const toggleAutoSpeak = () => {
    const next = !autoSpeakRef.current;
    autoSpeakRef.current = next;
    setAutoSpeak(next);
    void SecureStore.setItemAsync('tc.autoSpeak', next ? '1' : '0');
    if (!next) { Speech.stop(); setSpeaking(false); }
  };

  const js = useCallback((code: string) => {
    web.current?.injectJavaScript(`window.TC && (${code}); true;`);
  }, []);

  // button input goes through the terminal page (TC.*), which guards it
  // against tmux copy mode
  const sendKey = (k: string) => js(`TC.key(${JSON.stringify(k)})`);
  const sendPaste = (t: string) => js(`TC.paste(${JSON.stringify(t)})`);

  const paste = async () => {
    const t = await Clipboard.getStringAsync();
    if (t) sendPaste(t);
  };
  // 📎 attach: pick a screenshot (Photos on the phone, a file panel on the
  // Mac), upload it to the box, and drop the server-side path into the
  // message — Claude opens the image from that path itself.
  const [attaching, setAttaching] = useState(false);
  const attachUpload = async (name: string, b64: string) => {
    if (!box) return;
    setAttaching(true);
    try {
      const r = await uploadFile(box, name, b64);
      // an open dictation box composes in the app: the path joins the
      // draft. Otherwise put it straight on the prompt, where you can see it
      // and keep typing/dictating after it.
      if (dictating) {
        setDictText((t) => (t && !t.endsWith(' ') ? `${t} ` : t) + `${r.path} `);
      } else if (stripFocus) {
        setStripText((t) => (t && !t.endsWith(' ') ? `${t} ` : t) + `${r.path} `);
      } else {
        sendPaste(`${r.path} `);
      }
    } catch {
      Alert.alert('Upload failed', 'Could not send the file to the box.');
    } finally { setAttaching(false); }
  };
  // native drop (Mac/iPad): the zone copied the item into app tmp; read it
  // and ride the same upload path as 📎
  const handleDrop = async (e: DropEvent) => {
    const { name, path } = e.nativeEvent;
    try {
      const b64 = await FileSystem.readAsStringAsync(`file://${path}`,
        { encoding: FileSystem.EncodingType.Base64 });
      await attachUpload(name || 'dropped.png', b64);
    } catch {
      Alert.alert('Drop failed', 'Could not read the dropped file.');
    }
  };
  const attach = () => {
    Alert.alert('Attach', 'Uploads to the box and puts the file path in your message so Claude can open it.', [
      {
        text: 'Clipboard image',
        onPress: () => void (async () => {
          const img = await Clipboard.getImageAsync({ format: 'png' })
            .catch(() => null);
          if (!img?.data) {
            Alert.alert('No image on the clipboard',
              'Copy a screenshot first (⌘⇧⌃4 on the Mac), then try again.');
            return;
          }
          await attachUpload('clipboard.png',
            img.data.replace(/^data:image\/\w+;base64,/, ''));
        })(),
      },
      {
        text: 'Photo library',
        onPress: () => void (async () => {
          const res = await ImagePicker.launchImageLibraryAsync({
            mediaTypes: ['images'], base64: true, quality: 0.9,
          });
          const a = res.assets?.[0];
          if (a?.base64) await attachUpload(a.fileName ?? 'photo.jpg', a.base64);
        })(),
      },
      {
        text: 'Choose file',
        onPress: () => void (async () => {
          const res = await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true });
          const a = res.assets?.[0];
          if (!a) return;
          const b64 = await FileSystem.readAsStringAsync(a.uri,
            { encoding: FileSystem.EncodingType.Base64 });
          await attachUpload(a.name ?? 'file', b64);
        })(),
      },
      { text: 'Cancel', style: 'cancel' },
    ]);
  };
  // the hub's `claude` wrapper (agent.bashrc) resumes the tab's last chat.
  // Whatever it asks on the way up (folder trust, resume picker) shows in
  // the terminal.
  const startClaude = async () => {
    if (!box || !project) return;
    try {
      await termPaste(box, project.id, 'claude');
      await termKey(box, project.id, 'enter');
    } catch { /* next poll shows reality */ }
    setTimeout(() => pullNow.current(), 1500);
  };
  // paste + ⏎ — actually submits the message instead of leaving it on the
  // prompt for review; sequential so Enter can't outrun the paste
  const sendSubmit = (t: string) => {
    sendPaste(t);
    setTimeout(() => sendKey('enter'), 200);
  };

  // ⌨ drawer — the key row and paste/copy fold away; the bar keeps the
  // everyday buttons
  const [keysOpen, setKeysOpen] = useState(false);
  // ↻ hard-reload: bumping the nonce re-keys the WebView, forcing a fresh
  // term.html load + tmux attach — the escape hatch for the occasional
  // wrong-terminal-in-tab attach
  const [webNonce, setWebNonce] = useState(0);
  // 📜 tmux mouse/scroll mode — on by default fleet-wide (term.sh); this
  // toggles it per-session for when you want selection-style dragging.
  const [mouseOn, setMouseOn] = useState(true);
  useEffect(() => { setMouseOn(true); }, [projectId]);  // sessions default on
  const toggleMouse = async () => {
    if (!box || !project) return;
    try {
      const r = await termMouse(box, project.id, !mouseOn);
      setMouseOn(r.mouse === 'on');
    } catch { /* leave as-is */ }
  };

  // 📄 Copy — see the priority list inside (fresh selection → fresh tmux
  // buffer → scrollback).
  const copyOut = async () => {
    if (!box) return;
    // (1) what was just selected — a local xterm selection or a tmux copy
    // that arrived over OSC 52 (already on the clipboard; this re-asserts
    // it); (2) a fresh tmux buffer, for a term.html without the OSC 52
    // bridge (the server only returns one made in the last 2 minutes);
    // (3) the scrollback. Stale selections/buffers used to win here.
    let text = Date.now() - lastSelAt.current < 120000 ? lastSel.current : '';
    if (!text) {
      try { text = (await termBuffer(box)).content; } catch { /* fall through */ }
    }
    if (!text && project) {
      try { text = (await termCapture(box, project.id)).content; } catch { return; }
    }
    if (!text) return;
    await Clipboard.setStringAsync(text.replace(/\s+$/, ''));
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  // ＋ new tab — name + directory, straight onto the server registry (the
  // web dashboard's add-project, which didn't survive the app migration).
  // Missing directory → offer to create it (server mkdir -p on retry).
  const [addingTab, setAddingTab] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDir, setNewDir] = useState('');
  // folder picker inside the new-tab modal — server-side listing via
  // /api/browse (the phone can't see the box's filesystem any other way)
  const [browse, setBrowse] = useState<
    { dir: string; parent: string; entries: BrowseEntry[] } | null>(null);
  const openAddTab = () => {
    setNewDir((d) => d || (projectsRoot ? projectsRoot + '/' : ''));
    setBrowse(null);
    setAddingTab(true);
  };
  const closeAddTab = () => { setAddingTab(false); setBrowse(null); };
  const openBrowse = async (dir?: string) => {
    if (!box) return;
    // start from what's typed (minus any trailing slash / unfinished name the
    // server would reject) — the server falls back to $HOME if it's not a dir
    const start = dir ?? (newDir.trim().replace(/\/+$/, '') || projectsRoot || '/home');
    try { setBrowse(await browseDir(box, start)); }
    catch { /* box unreachable — the Add path still works by typing */ }
  };
  const submitNewTab = async (create: boolean) => {
    if (!box) return;
    const name = newName.trim(), dir = newDir.trim();
    if (!name || !dir) return;
    try {
      const r = await createProject(box, name, dir, create);
      closeAddTab();
      setNewName('');
      setNewDir('');
      await loadProjects();
      setStatus('connecting');
      setProjectId(r.id);
    } catch (e) {
      if (e instanceof ApiError && e.body?.missing_dir) {
        Alert.alert('Directory not found', `Create ${dir}?`, [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Create it', onPress: () => void submitNewTab(true) },
        ]);
      } else {
        Alert.alert('Could not add tab',
          e instanceof Error ? e.message : String(e));
      }
    }
  };

  // long-press a project: move/hide/unhide/delete (mirrors the web sidebar)
  const projectMenu = (p: Project) => {
    if (!box) return;
    const b = box;
    const reload = () => void loadProjects();
    if (p.builtin) {
      // shells: open another, or end this one's tmux session (the numbered
      // tab then disappears; _shell itself stays listed, just reset)
      Alert.alert(p.name, 'A plain terminal in the home directory, no project attached.', [
        { text: 'New shell', onPress: openNewShell },
        {
          text: shellN(p.id) > 1 ? 'Close this shell' : 'Reset this shell', style: 'destructive',
          onPress: () => void deleteProject(b, p.id).then(() => {
            if (p.id === projectId) { setStatus('connecting'); setProjectId('_shell'); }
            if (shellN(p.id) > 1) setProjects((cur) => cur.filter((x) => x.id !== p.id));
            else setWebNonce((n) => n + 1);
            reload();
          }).catch(() => {}),
        },
        { text: 'Cancel', style: 'cancel' },
      ]);
      return;
    }
    Alert.alert(p.name, undefined, [
      { text: '↑ Move up',
        onPress: () => void moveProject(b, p.id, -1).then(reload).catch(() => {}) },
      { text: '↓ Move down',
        onPress: () => void moveProject(b, p.id, 1).then(reload).catch(() => {}) },
      p.hidden
        ? { text: 'Unhide', onPress: () => void setProjectHidden(b, p.id, false).then(reload) }
        : { text: 'Hide', onPress: () => void setProjectHidden(b, p.id, true).then(reload) },
      {
        text: 'Delete tab', style: 'destructive',
        onPress: () => Alert.alert(`Delete "${p.name}"?`,
          'Files on disk are NOT touched — this only removes the tab and its tmux session.',
          [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Delete', style: 'destructive',
              onPress: () => void deleteProject(b, p.id).then(reload) },
          ]),
      },
      { text: 'Cancel', style: 'cancel' },
    ]);
  };

  const pickBox = (b: Box) => {
    if (!tokenAlive(b)) {
      Alert.alert(`${b.name} session expired`,
        'Go back to the machines screen and log in again.');
      return;
    }
    if (b.id === boxId) return;
    // render the cached list instantly and jump straight to the remembered
    // tab instead of waiting behind the project-list refresh
    const cached = projCache.current[b.id];
    const remembered = lastByBox.current[b.id];
    setProjects(cached ?? []);
    setProjectId(
      cached && remembered && cached.some((p) => p.id === remembered) ? remembered
        : cached ? cached.find((p) => !p.hidden)?.id
        : remembered);
    setStatus('connecting');
    setBoxId(b.id);
  };

  // stretch rows to consume the sidebar: available height / slot count,
  // clamped between a dense minimum and a billboard maximum (both zoomed)
  const slots = visible.length + (showHidden ? hidden.length : 0) +
    (showIdle ? idle.length : 0);
  const availH = sideH - 46 /* zoom bar */ - 12 /* padding */ -
    (hidden.length ? 30 : 0) /* hidden header */ - (idle.length ? 30 : 0);
  const rowH = slots > 0 && availH > 0
    ? Math.max(34 * Z, Math.min(84 * Z, availH / slots - 3))
    : 40 * Z;

  const projectRow = (p: Project, compact: boolean) => (
    <Pressable
      key={p.id}
      style={[
        compact ? s.pchip : s.prow,
        compact
          ? { paddingHorizontal: 10 * Z, paddingVertical: 6 * Z }
          : { height: rowH, paddingHorizontal: 9 * Z },
        { borderLeftColor: p.color ?? 'transparent' },
        p.id === projectId && s.pactive,
        p.hidden && { opacity: 0.5 },
      ]}
      /* tapping the shell tab you're already on opens another shell */
      onPress={() => {
        if (p.builtin && p.id === projectId) { openNewShell(); return; }
        setStatus('connecting'); setProjectId(p.id);
      }}
      onLongPress={() => projectMenu(p)}
    >
      {p.claude_running && <View style={s.claude} />}
      <Text style={[s.pname, { fontSize: 13 * Z }, p.id === projectId && { color: C.text }]}
        numberOfLines={1}>{p.name}</Text>
    </Pressable>
  );

  // the terminal column doubles as a native drop target where the zone
  // exists (Mac/iPad): a dropped file uploads like 📎. term.html handles
  // drops that land on the page itself.
  const DropWrap: ElementType = TCDropZone ?? View;
  const dropProps = TCDropZone
    ? { onDrop: (e: DropEvent) => void handleDrop(e) } : {};

  // the button bar, hoisted so each layout can place it: phones peg it under
  // the project chips — sideways-sliding a bar at the very bottom fights the
  // iOS home-indicator gesture; wide screens keep it at the bottom, where a
  // mouse doesn't care.
  const termBarEl = (
    <ScrollView
      horizontal keyboardShouldPersistTaps="always"
      showsHorizontalScrollIndicator={false}
      style={[s.bar, !wide && s.barTop]} contentContainerStyle={s.barInner}
    >
      {/* The terminal view stands on its own: swipe scrolls, long-press
          selects (term.html), and the three things a phone can't do
          inside a terminal sit on the bar itself — 🎤 dictation box,
          📎 attach, ⌄ hide keyboard. Rarer keys fold into ⌨. */}
      {/* 🎤 iOS dictation streams partial phrases and typing those into
          xterm duplicates every fragment — the box captures it cleanly */}
      {/* phones have the strip on the keyboard instead (stripEl) */}
      {wide && (
        <Pressable style={s.kbtn}
          onPress={() => { setDictText(''); setDictating(true); }}>
          <Text style={s.klabel}>🎤</Text>
        </Pressable>
      )}
      {/* 📎 upload a screenshot/file to the box; its path lands on the
          prompt for Claude to open */}
      <Pressable style={s.kbtn} onPress={attach} disabled={attaching}>
        <Text style={s.klabel}>{attaching ? '⏳' : '📎'}</Text>
      </Pressable>
      {/* ⌄ put the on-screen keyboard away (only while it's up; a
          hardware keyboard never raises it) */}
      {kbUp && !wide && (
        <Pressable style={s.kbtn}
          onPress={() => { js('TC.blurKeyboard()'); Keyboard.dismiss(); }}>
          <Text style={[s.klabel, { fontWeight: '700' }]}>⌄</Text>
        </Pressable>
      )}
      {/* from the transcript, so only on tabs that have one: 🔊 reads
          Claude's latest reply aloud (tap again stops; long-press arms
          auto-read of each new reply), 📄 Reply copies it as clean text */}
      {chatAvail === true && (
        <Pressable
          style={[s.kbtn, autoSpeak && { borderColor: C.accent }]}
          onPress={speakLatest} onLongPress={toggleAutoSpeak}>
          <Text style={s.klabel}>{speaking ? '⏹' : '🔊'}</Text>
        </Pressable>
      )}
      {chatAvail === true && (
        <Pressable style={[s.kbtn, s.kwide]} onPress={() => void copyReply()}>
          <Text style={s.klabel}>{replyCopied ? '✓ Copied' : '📄 Reply'}</Text>
        </Pressable>
      )}
      {/* Aa: next terminal text size (term.html keeps it per box) */}
      <Pressable style={s.kbtn} onPress={() => js('TC.cycleFont()')}>
        <Text style={s.klabel}>Aa</Text>
      </Pressable>
      <Pressable style={[s.kbtn, keysOpen && { borderColor: C.accent }]}
        onPress={() => setKeysOpen(!keysOpen)}>
        <Text style={[s.klabel, keysOpen && { color: C.accent }]}>⌨</Text>
      </Pressable>
      {/* ↻ force a fresh terminal attach — for when a tab comes up
          showing the wrong project's session */}
      <Pressable style={s.kbtn}
        onPress={() => { setStatus('connecting'); setWebNonce((n) => n + 1); }}>
        <Text style={s.klabel}>↻</Text>
      </Pressable>
      {/* 📜 tmux mouse mode. Phones need it ON — swipe-scroll and
          long-press select are built on it — so only wide screens get
          the toggle (off = plain drag selects in xterm itself). */}
      {wide && (
        <Pressable
          style={[s.kbtn, mouseOn && { borderColor: C.accent }]}
          onPress={toggleMouse}>
          <Text style={[s.klabel, mouseOn && { color: C.accent }]}>📜</Text>
        </Pressable>
      )}
      {keysOpen && (
        <>
          <View style={s.sep} />
          <Pressable style={s.kbtn} onPress={paste}>
            <Text style={s.klabel}>📋</Text>
          </Pressable>
          <Pressable style={s.kbtn} onPress={copyOut}>
            <Text style={s.klabel}>{copied ? '✓' : '📄'}</Text>
          </Pressable>
          {KEYS.map((k) => (
            <Pressable key={k.key} style={[s.kbtn, k.wide && s.kwide]}
              onPress={() => sendKey(k.key)}>
              <Text style={s.klabel}>{k.label}</Text>
            </Pressable>
          ))}
        </>
      )}
    </ScrollView>
  );
  // claude exited and the tab is back at a shell prompt (tabs with a
  // transcript only): say so, with ▶ Resume one tap away
  // Phones: a text strip that rides on top of the keyboard. The keyboard
  // types into the terminal as always; tap the strip and it takes the
  // keyboard, so iOS dictation (which rewrites earlier words as it hears
  // more — garbage if typed straight into a terminal) revises inside a real
  // text field. Return sends the text + ⏎ and hands the keyboard back to
  // the terminal; Return on an empty strip is just ⏎.
  const stripSubmit = () => {
    const t = stripText;
    setStripText('');
    if (t.trim()) sendSubmit(t); else sendKey('enter');
    stripRef.current?.blur();
    js('TC.focus()');
  };
  const stripEl = (
    <View style={s.stripRow}>
      <TextInput
        ref={stripRef}
        style={[s.strip, stripFocus && { borderColor: C.accent }]}
        multiline submitBehavior="submit" returnKeyType="send"
        placeholder="🎤 Tap here to dictate…" placeholderTextColor={C.muted}
        value={stripText} onChangeText={setStripText}
        onFocus={() => setStripFocus(true)} onBlur={() => setStripFocus(false)}
        onSubmitEditing={stripSubmit}
      />
    </View>
  );

  const promptBanner = chatStatus.atShell && chatAvail === true ? (
    <View style={s.shellBanner}>
      <Text style={s.shellBannerText}>
        ⏹ Claude isn't running in this tab — it's at the shell prompt
      </Text>
      <View style={s.promptKeys}>
        <Pressable style={[s.promptKey, s.shellGo]} onPress={() => void startClaude()}>
          <Text style={s.shellGoText}>▶ Resume Claude</Text>
        </Pressable>
      </View>
    </View>
  ) : null;

  return (
    <SafeAreaView style={s.root} edges={['top', 'left', 'right']}>
      <Stack.Screen options={{ headerShown: false }} />
      {/* header: back + machine chips + connection dot */}
      <View style={s.header}>
        <Pressable style={s.back} onPress={() => router.back()}>
          <Text style={s.backTxt}>‹</Text>
        </Pressable>
        <ScrollView horizontal showsHorizontalScrollIndicator={false}
          contentContainerStyle={s.chips}>
          {boxes.map((b) => (
            <Pressable key={b.id}
              style={[s.chip, b.id === boxId && s.chipActive,
                !tokenAlive(b) && s.chipDead]}
              onPress={() => pickBox(b)}>
              <Text style={[s.chipTxt, b.id === boxId && { color: C.text }]}>
                {b.name}
              </Text>
            </Pressable>
          ))}
        </ScrollView>
        <View style={[s.dot, {
          backgroundColor:
            status === 'up' ? C.green : status === 'down' ? C.red : C.amber,
        }]} />
      </View>

      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <View style={s.body}>
          {/* wide: persistent project sidebar */}
          {wide && (
            <View
              style={[s.sidebar, { width: 190 * Z }]}
              onLayout={(e) => setSideH(e.nativeEvent.layout.height)}
            >
              <ScrollView contentContainerStyle={{ padding: 6 }}>
                {visible.map((p) => projectRow(p, false))}
                {idle.length > 0 && (
                  <Pressable style={s.hiddenHdr} onPress={() => setShowIdle(!showIdle)}>
                    <Text style={s.hiddenHdrTxt}>
                      {showIdle ? '▾' : '▸'} Idle ({idle.length})
                    </Text>
                  </Pressable>
                )}
                {showIdle && idle.map((p) => projectRow(p, false))}
                {hidden.length > 0 && (
                  <Pressable style={s.hiddenHdr} onPress={() => setShowHidden(!showHidden)}>
                    <Text style={s.hiddenHdrTxt}>
                      {showHidden ? '▾' : '▸'} Hidden ({hidden.length})
                    </Text>
                  </Pressable>
                )}
                {showHidden && hidden.map((p) => projectRow(p, false))}
                <Pressable style={s.hiddenHdr} onPress={() => openAddTab()}>
                  <Text style={s.hiddenHdrTxt}>＋ New tab</Text>
                </Pressable>
              </ScrollView>
              {/* tab zoom for big monitors */}
              <View style={s.zoomRow}>
                <Pressable style={s.zoomBtn} onPress={() => bumpZoom(-1)}>
                  <Text style={s.zoomTxt}>A−</Text>
                </Pressable>
                <Pressable style={s.zoomBtn} onPress={() => bumpZoom(1)}>
                  <Text style={s.zoomTxt}>A+</Text>
                </Pressable>
              </View>
            </View>
          )}
          <DropWrap style={{ flex: 1 }} {...dropProps}>
            {/* narrow: project chip strip stays in sight above the terminal */}
            {!wide && (
              <ScrollView horizontal showsHorizontalScrollIndicator={false}
                style={s.pstrip} contentContainerStyle={s.pstripInner}>
                {visible.map((p) => projectRow(p, true))}
                {idle.length > 0 && (
                  <Pressable style={[s.pchip, { borderLeftColor: 'transparent' }]}
                    onPress={() => setShowIdle(!showIdle)}>
                    <Text style={s.pname}>💤 {idle.length}</Text>
                  </Pressable>
                )}
                {showIdle && idle.map((p) => projectRow(p, true))}
                {hidden.length > 0 && (
                  <Pressable style={[s.pchip, { borderLeftColor: 'transparent' }]}
                    onPress={() => setShowHidden(!showHidden)}>
                    <Text style={s.pname}>🫥 {hidden.length}</Text>
                  </Pressable>
                )}
                {showHidden && hidden.map((p) => projectRow(p, true))}
                <Pressable style={[s.pchip, { borderLeftColor: 'transparent' }]}
                  onPress={() => openAddTab()}>
                  <Text style={s.pname}>＋</Text>
                </Pressable>
              </ScrollView>
            )}
            {/* phones: the button bar rides just under the tabs — top of
                screen, where your eyes and thumb already are */}
            {!wide && promptBanner}
            {!wide && termBarEl}
            {box && project ? (
              <WebView
                key={`${box.id}:${project.id}:${webNonce}`}
                ref={web}
                source={{ uri: termUrl(box, project.id) }}
                style={s.web}
                originWhitelist={['https://*', 'http://*']}
                keyboardDisplayRequiresUserAction={false}
                /* the page never scrolls (term.html turns swipes into tmux
                   scrolling itself); left on, iOS pans the whole terminal
                   and tmux's status bar drifts off the bottom edge */
                scrollEnabled={false}
                bounces={false}
                overScrollMode="never"
                automaticallyAdjustContentInsets={false}
                contentInsetAdjustmentBehavior="never"
                hideKeyboardAccessoryView
                allowsLinkPreview={false}
                setSupportMultipleWindows={false}
                onMessage={(ev) => {
                  try {
                    const m = JSON.parse(ev.nativeEvent.data);
                    if (m.type === 'connected') setStatus('up');
                    else if (m.type === 'disconnected') setStatus('connecting');
                    else if (m.type === 'failed') setStatus('down');
                    else if (m.type === 'selection' && m.text) {
                      lastSel.current = m.text;
                      lastSelAt.current = Date.now();
                      void Clipboard.setStringAsync(m.text);
                    } else if (m.type === 'link' && /^https?:\/\//i.test(m.url ?? '')) {
                      // a tapped/clicked URL in the terminal -> system browser
                      void Linking.openURL(m.url).catch(() => {});
                    }
                  } catch { /* not ours */ }
                }}
              />
            ) : (
              <View style={[s.web, s.center]}>
                <Text style={{ color: C.muted }}>
                  {boxes.length ? 'Loading projects…' : 'No machines — go back and add one.'}
                </Text>
              </View>
            )}
            {!wide && box && project && stripEl}
            {wide && promptBanner}
            {wide && termBarEl}
          </DropWrap>
        </View>
      </KeyboardAvoidingView>

      {/* ＋ new tab — name + directory (server expands ~). 📁 opens a
          server-side folder browser (/api/browse): tap to descend, ⬆︎ to go
          up, "Use" drops the current folder into the directory field — type
          a new subfolder name after it and Add offers to create it. */}
      <Modal visible={addingTab} transparent animationType="fade"
        onRequestClose={closeAddTab}>
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={s.dictWrap}
        >
          <View style={s.dictBox}>
            <Text style={s.dictTitle}>＋ New tab</Text>
            <TextInput
              style={s.addInput} autoFocus
              placeholder="Name" placeholderTextColor={C.muted}
              value={newName} onChangeText={setNewName}
            />
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <TextInput
                style={[s.addInput, { flex: 1 }]}
                autoCapitalize="none" autoCorrect={false}
                placeholder="Directory (e.g. ~/projects/foo)"
                placeholderTextColor={C.muted}
                value={newDir} onChangeText={setNewDir}
              />
              <Pressable style={s.kbtn}
                onPress={() => { browse ? setBrowse(null) : void openBrowse(); }}>
                <Text style={s.klabel}>📁</Text>
              </Pressable>
            </View>
            {browse && (
              <View style={s.browseBox}>
                <View style={s.browseHdr}>
                  <Text style={s.browsePath} numberOfLines={1}>{browse.dir}</Text>
                  <Pressable style={s.browseUse}
                    onPress={() => { setNewDir(browse.dir); setBrowse(null); }}>
                    <Text style={{ color: C.bg, fontWeight: '600', fontSize: 13 }}>Use</Text>
                  </Pressable>
                </View>
                <ScrollView style={{ maxHeight: 250 }}
                  keyboardShouldPersistTaps="handled">
                  {browse.dir !== '/' && (
                    <Pressable style={s.browseRow}
                      onPress={() => void openBrowse(browse.parent)}>
                      <Text style={s.browseName}>⬆︎  ..</Text>
                    </Pressable>
                  )}
                  {browse.entries
                    .filter((e) => e.is_dir && !e.name.startsWith('.'))
                    .map((e) => (
                      <Pressable key={e.path} style={s.browseRow}
                        onPress={() => void openBrowse(e.path)}>
                        <Text style={s.browseName} numberOfLines={1}>📁 {e.name}</Text>
                      </Pressable>
                    ))}
                  {!browse.entries.some((e) => e.is_dir && !e.name.startsWith('.')) && (
                    <Text style={[s.browseName, { color: C.muted, padding: 10 }]}>
                      no subfolders — Use this one or type a new name after it
                    </Text>
                  )}
                </ScrollView>
              </View>
            )}
            <View style={s.dictBtns}>
              <Pressable style={s.kbtn} onPress={closeAddTab}>
                <Text style={{ color: C.muted }}>Cancel</Text>
              </Pressable>
              <Pressable style={[s.kbtn, s.kwide, { backgroundColor: C.accent }]}
                onPress={() => void submitNewTab(false)}>
                <Text style={{ color: C.bg, fontWeight: '600' }}>Add</Text>
              </Pressable>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* 🎤 dictation box — iOS dictation streams partial phrases, and typing
          those straight into xterm duplicates every fragment. A native input
          captures it cleanly; Send bracketed-pastes it onto the prompt
          WITHOUT running it, so you review and hit ⏎ yourself. */}
      <Modal visible={dictating} transparent animationType="fade"
        onRequestClose={() => setDictating(false)}>
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={s.dictWrap}
        >
          <View style={s.dictBox}>
            <Text style={s.dictTitle}>🎤 Dictate to terminal</Text>
            <TextInput
              style={s.dictInput}
              multiline autoFocus
              placeholder="Speak or type here…" placeholderTextColor={C.muted}
              value={dictText} onChangeText={setDictText}
            />
            <View style={s.dictBtns}>
              <Pressable style={s.kbtn} onPress={() => setDictating(false)}>
                <Text style={{ color: C.muted }}>Cancel</Text>
              </Pressable>
              <Pressable style={[s.kbtn, s.kwide]}
                onPress={() => {
                  if (dictText.trim()) sendPaste(dictText);
                  setDictating(false);
                }}>
                <Text style={s.klabel}>Place only</Text>
              </Pressable>
              <Pressable style={[s.kbtn, s.kwide, { backgroundColor: C.accent }]}
                onPress={() => {
                  if (dictText.trim()) void sendSubmit(dictText);
                  setDictating(false);
                }}>
                <Text style={{ color: C.bg, fontWeight: '600' }}>Send ⏎</Text>
              </Pressable>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.panel },
  header: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    backgroundColor: C.panel, borderBottomWidth: 1, borderBottomColor: C.border,
    paddingHorizontal: 8, paddingVertical: 6,
  },
  back: { paddingHorizontal: 8, paddingVertical: 2 },
  backTxt: { color: C.accent, fontSize: 26, lineHeight: 28 },
  chips: { gap: 6, alignItems: 'center' },
  chip: {
    paddingHorizontal: 12, paddingVertical: 6, borderRadius: 15,
    backgroundColor: C.panel2, borderWidth: 1, borderColor: C.border,
  },
  chipActive: { borderColor: C.accent },
  chipDead: { opacity: 0.45 },
  chipTxt: { color: C.muted, fontSize: 13, fontWeight: '600' },
  dot: { width: 9, height: 9, borderRadius: 5, marginHorizontal: 6 },
  body: { flex: 1, flexDirection: 'row', backgroundColor: '#000' },
  sidebar: {
    backgroundColor: C.bg,
    borderRightWidth: 1, borderRightColor: C.border,
  },
  zoomRow: {
    flexDirection: 'row', gap: 6, padding: 8,
    borderTopWidth: 1, borderTopColor: C.border,
  },
  zoomBtn: {
    flex: 1, alignItems: 'center', paddingVertical: 6, borderRadius: 7,
    backgroundColor: C.panel2, borderWidth: 1, borderColor: C.border,
  },
  zoomTxt: { color: C.muted, fontSize: 13, fontWeight: '600' },
  prow: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    padding: 9, borderRadius: 7, marginBottom: 3,
    borderLeftWidth: 3, borderLeftColor: 'transparent',
  },
  pchip: {
    flexDirection: 'row', alignItems: 'center', gap: 5,
    paddingHorizontal: 10, paddingVertical: 6, borderRadius: 7,
    backgroundColor: C.bg, borderLeftWidth: 3,
  },
  pactive: { backgroundColor: C.panel2 },
  hiddenHdr: { padding: 8, marginTop: 4 },
  hiddenHdrTxt: { color: C.muted, fontSize: 12 },
  pname: { color: C.muted, fontSize: 13, flexShrink: 1 },
  claude: { width: 7, height: 7, borderRadius: 4, backgroundColor: C.green },
  pstrip: {
    flexGrow: 0, backgroundColor: C.bg,
    borderBottomWidth: 1, borderBottomColor: C.border,
  },
  pstripInner: { padding: 5, gap: 5, alignItems: 'center' },
  web: { flex: 1, backgroundColor: '#000' },
  barTop: {
    borderTopWidth: 0, borderBottomWidth: 1, borderBottomColor: C.border,
  },
  promptKeys: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  promptKey: {
    borderColor: C.border, borderWidth: 1, borderRadius: 8,
    paddingHorizontal: 12, paddingVertical: 8, minWidth: 40, alignItems: 'center',
  },
  promptKeyText: { color: C.muted, fontSize: 14, fontWeight: '600' },
  shellBanner: {
    backgroundColor: C.panel, borderColor: C.red, borderWidth: 1,
    borderRadius: 10, margin: 8, padding: 10, gap: 8,
  },
  shellBannerText: { color: C.red, fontSize: 13, fontWeight: '600' },
  shellGo: { backgroundColor: C.accent, borderColor: C.accent },
  shellGoText: { color: C.bg, fontSize: 14, fontWeight: '600' },
  center: { alignItems: 'center', justifyContent: 'center' },
  bar: {
    flexGrow: 0, backgroundColor: C.panel,
    borderTopWidth: 1, borderTopColor: C.border,
  },
  barInner: { padding: 8, gap: 6, alignItems: 'center' },
  kbtn: {
    minWidth: 44, height: 50, borderRadius: 8, paddingHorizontal: 10,
    backgroundColor: C.panel2, borderWidth: 1, borderColor: C.border,
    alignItems: 'center', justifyContent: 'center',
  },
  dictWrap: {
    flex: 1, backgroundColor: 'rgba(0,0,0,.6)',
    justifyContent: 'center', padding: 22,
  },
  stripRow: { paddingHorizontal: 6, paddingVertical: 4, backgroundColor: C.bg },
  strip: {
    color: C.text, fontSize: 16, maxHeight: 96, minHeight: 36,
    paddingHorizontal: 10, paddingTop: 8, paddingBottom: 8,
    borderRadius: 8, borderWidth: 1, borderColor: C.border,
    backgroundColor: C.panel,
  },
  dictBox: {
    backgroundColor: C.panel, borderRadius: 12, padding: 16,
    borderWidth: 1, borderColor: C.border, gap: 10,
  },
  dictTitle: { color: C.text, fontSize: 16, fontWeight: '600' },
  dictInput: {
    minHeight: 120, maxHeight: 260, textAlignVertical: 'top',
    backgroundColor: C.bg, borderColor: C.border, borderWidth: 1,
    borderRadius: 8, color: C.text, padding: 11, fontSize: 16,
  },
  dictBtns: { flexDirection: 'row', gap: 8, justifyContent: 'flex-end' },
  addInput: {
    backgroundColor: C.bg, borderColor: C.border, borderWidth: 1,
    borderRadius: 8, color: C.text, padding: 11, fontSize: 16,
  },
  browseBox: {
    backgroundColor: C.bg, borderColor: C.border, borderWidth: 1,
    borderRadius: 8, overflow: 'hidden',
  },
  browseHdr: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    paddingHorizontal: 10, paddingVertical: 8,
    borderBottomWidth: 1, borderBottomColor: C.border,
    backgroundColor: C.panel2,
  },
  browsePath: { flex: 1, color: C.muted, fontSize: 13 },
  browseUse: {
    backgroundColor: C.accent, borderRadius: 6,
    paddingHorizontal: 12, paddingVertical: 5,
  },
  browseRow: {
    paddingHorizontal: 10, paddingVertical: 9,
    borderBottomWidth: 1, borderBottomColor: C.border,
  },
  browseName: { color: C.text, fontSize: 15 },
  kwide: { paddingHorizontal: 14 },
  klabel: { color: C.text, fontSize: 14 },
  sep: { width: 1, height: 24, backgroundColor: C.border, marginHorizontal: 4 },
});
