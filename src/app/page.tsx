"use client"
import { useCallback, useEffect, useRef, useState } from 'react';
import { core } from "@tauri-apps/api";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow, LogicalSize } from "@tauri-apps/api/window";
import { AlertCircle, CheckCircle, Cpu, Wifi, Bluetooth, Usb, ArrowRight, RefreshCw, X, Plus, Upload, Trash2, Download, Github, Lightbulb } from "lucide-react";
type FirmwareFile = [string, string]; // [name, url]
import Link from "next/link";
import { open } from '@tauri-apps/plugin-shell';

// Chords firmware: merged images from upsidedownlabs/Chords-Arduino-Firmware releases,
// kept up to date in AppData/files/chords/ by sync_chords_firmwares.
const CHORDS_FILES: Record<string, string> = {
  BLE: "Chords-NPG-LITE-BLE-ESP32C6.merged.bin",
  Serial: "Chords-NPG-LITE-Serial-ESP32C6.merged.bin",
  WiFi: "Chords-NPG-LITE-WiFi-ESP32C6.merged.bin",
};
// Window width from tauri.conf.json; the height is fitted to the content at runtime.
const WINDOW_WIDTH = 900;
const CHORDS_CHECKING_NOTICE = 'Checking for the latest Chords firmware...';
const CHORDS_STILL_CHECKING_ERROR = 'Error: Still checking for the latest Chords firmware. Please try again in a moment.';

type ChordsFirmwareStatus = {
  kind: string;
  file: string;
  available: boolean;
  tag: string | null;
  downloaded: boolean;
  updated: boolean;
  error: string | null;
};
type ChordsSyncResult = { online: boolean; latestTag: string | null; firmwares: ChordsFirmwareStatus[] };
type ProjectFirmwareList = { tag: string; firmwares: FirmwareFile[] };
type ProjectUpdate = {
  status: "updated" | "upToDate" | "offline" | "untracked" | "notInRelease" | "failed";
  tag: string | null;
  previousTag: string | null;
  error: string | null;
};

// One sync per page load, even though React Strict Mode runs effects twice in development.
let chordsSyncPromise: Promise<ChordsSyncResult> | null = null;
const syncChordsOnce = () => {
  chordsSyncPromise ??= core.invoke<ChordsSyncResult>("sync_chords_firmwares");
  return chordsSyncPromise;
};

const describeChordsSync = (result: ChordsSyncResult): string => {
  const available = result.firmwares.filter(f => f.available);
  const errors = result.firmwares.filter(f => f.error).map(f => `${f.kind}: ${f.error}`);
  const withErrors = (line: string) => (errors.length ? `${line}\n${errors.join("\n")}` : line);

  if (available.length === 0) {
    return withErrors("Chords firmware not downloaded yet. Connect to the internet and restart the app.");
  }

  const tags = [...new Set(available.map(f => f.tag ?? "unknown version"))].join(", ");
  let line: string;
  if (!result.online) line = `Offline: using saved Chords firmware (${tags})`;
  else if (available.some(f => f.updated)) line = `Updated Chords firmware to ${tags}`;
  else if (available.some(f => f.downloaded)) line = `Downloaded Chords firmware (${tags})`;
  else line = `Chords firmware ready (${tags})`;

  const missing = result.firmwares.filter(f => !f.available).map(f => f.kind);
  if (missing.length) line += `. Not available yet: ${missing.join(", ")}`;
  return withErrors(line);
};

export default function Home() {
  const [ports, setPorts] = useState<string[]>([]);
  const [selectedPort, setSelectedPort] = useState('');
  // In-app replacement for window.confirm/alert: those are silently ignored by
  // the macOS webview (confirm() returns false), which broke deleting firmware.
  const [dialog, setDialog] = useState<{ message: string; onConfirm?: () => void } | null>(null);
  // Every error is shown as a toast (bottom-right, auto-dismissed), never only
  // logged: console.error also opens the Next.js dev overlay, which users
  // should not see. Errors are logged with console.warn instead.
  const [toasts, setToasts] = useState<{ id: number; title: string; message: string }[]>([]);
  const toastId = useRef(0);
  const dismissToast = (id: number) => setToasts(prev => prev.filter(t => t.id !== id));
  const showError = (title: string, err?: unknown) => {
    if (err !== undefined) console.warn(title, err);
    const id = ++toastId.current;
    setToasts(prev => [...prev, { id, title, message: err === undefined ? '' : String(err) }]);
    setTimeout(() => dismissToast(id), 8000);
  };
  const [output, setOutput] = useState('');
  const outputRef = useRef(output); // latest output, read by the async Chords check
  useEffect(() => {
    outputRef.current = output;
  }, [output]);
  const [firmwareType, setFirmwareType] = useState('');
  const [showPopover, setShowPopover] = useState(false);
  const [isFlashing, setIsFlashing] = useState(false);
  const [flashStage, setFlashStage] = useState(''); // live status from esptool, shown on the Flash button
  const [flashStatus, setFlashStatus] = useState(''); // 'success', 'error', or ''
  const [nextStep, setNextStep] = useState(''); // what to do after a successful flash
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [customFirmwares, setCustomFirmwares] = useState<string[]>([]);
  const [showUploadDialog, setShowUploadDialog] = useState(false);
  const [newFirmwareName, setNewFirmwareName] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [showGithubDialog, setShowGithubDialog] = useState(false);
  const [githubFirmwares, setGithubFirmwares] = useState<FirmwareFile[]>([]);
  const [isFetchingGithub, setIsFetchingGithub] = useState(false);
  const [githubTag, setGithubTag] = useState('');
  const [chordsSync, setChordsSync] = useState<ChordsSyncResult | null>(null);
  const [chordsNotice, setChordsNotice] = useState(CHORDS_CHECKING_NOTICE);
  const [downloadingFirmware, setDownloadingFirmware] = useState<string | null>(null);
  const [downloadedFirmwares, setDownloadedFirmwares] = useState<string[]>([]);
  const [isFirmwareExists, setIsFirmwareExists] = useState(false);
  const [isFlashed, setIsFlashed] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  // Height of the Custom Firmwares section while it shows the (tall) empty-state
  // help. Kept as its minimum once firmware is added, so the page, and with it
  // the auto-fitted window, does not shrink when the first firmware arrives.
  const [customSectionMinHeight, setCustomSectionMinHeight] = useState(0);
  const measureEmptyCustomSection = useCallback((node: HTMLDivElement | null) => {
    if (node) setCustomSectionMinHeight(prev => Math.max(prev, node.offsetHeight));
  }, []);

  // Size the window to the page instead of a fixed height, so the whole UI is
  // visible on every OS. The size we request isn't always the space the page
  // gets: macOS counts its title bar inside it (the page came out ~28px short
  // and scrolled). So request the content height, see what viewport we really
  // got, learn that per-OS offset, and correct once. Re-runs when the content
  // changes (e.g. custom firmwares added). Capped to the screen: if ever
  // taller than that, the page scrolls normally.
  useEffect(() => {
    const el = contentRef.current;
    if (!el || !('__TAURI_INTERNALS__' in window)) return;
    const appWindow = getCurrentWindow();
    const viewportHeight = () => document.documentElement.clientHeight;
    // Resolve once the viewport has changed from `before` and settled, or after 1s.
    const settled = (before: number) => new Promise<void>(resolve => {
      const start = performance.now();
      const check = () => {
        if (viewportHeight() !== before || performance.now() - start > 1000) {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        } else {
          requestAnimationFrame(check);
        }
      };
      check();
    });
    let offset = 0; // requested height minus the viewport height we actually get
    let running = false;
    let again = false;
    const fit = async () => {
      if (running) { again = true; return; }
      running = true;
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          const needed = Math.min(Math.ceil(el.getBoundingClientRect().height), window.screen.availHeight - 80);
          const before = viewportHeight();
          if (needed === before) break;
          const requested = needed + offset;
          await appWindow.setSize(new LogicalSize(WINDOW_WIDTH, requested));
          await settled(before);
          offset = requested - viewportHeight();
        }
      } catch (err) {
        console.warn('Window resize failed:', err);
      } finally {
        running = false;
        if (again) { again = false; fit(); }
      }
    };
    const observer = new ResizeObserver(() => { fit(); });
    observer.observe(el);
    fit();
    return () => observer.disconnect();
  }, []);

  // Poll for serial ports at regular intervals
  useEffect(() => {
    const pollInterval = setInterval(() => {
      refreshPorts();
    }, 3000); // Poll every 3 seconds

    // Initial load
    refreshPorts();
    loadCustomFirmwares();
    syncChordsFirmwares();

    return () => clearInterval(pollInterval); // Cleanup on unmount
  }, []);

  // Live flashing stage sent by flash_firmware ("Connecting...", "Flashing... 42%", ...).
  useEffect(() => {
    let stopListening: (() => void) | undefined;
    let cancelled = false;
    listen<string>("flash-progress", (event) => setFlashStage(event.payload)).then((unlisten) => {
      if (cancelled) unlisten();
      else stopListening = unlisten;
    });
    return () => {
      cancelled = true;
      stopListening?.();
    };
  }, []);

  const syncChordsFirmwares = async () => {
    let notice: string;
    try {
      const result = await syncChordsOnce();
      setChordsSync(result);
      notice = describeChordsSync(result);
    } catch (err) {
      console.warn("Error syncing Chords firmware:", err);
      setChordsSync({ online: false, latestTag: null, firmwares: [] });
      notice = `Could not prepare Chords firmware: ${String(err)}`;
    }
    console.log(notice);
    setChordsNotice(notice);
    // Replace only our own "checking" text, never another message, and drop the error styling with it.
    if (outputRef.current === CHORDS_CHECKING_NOTICE || outputRef.current === CHORDS_STILL_CHECKING_ERROR) {
      setOutput(notice);
      setFlashStatus('');
    }
  };

  const refreshPorts = async () => {
    setIsRefreshing(true);
    try {
      setPorts(await core.invoke<string[]>("list_serial_ports"));
    } catch (err) {
      showError("Could not list serial ports", err);
    } finally {
      setIsRefreshing(false);
    }
  };

  const loadCustomFirmwares = async () => {
    try {
      const firmwares = await core.invoke<string[]>("list_custom_firmwares");
      setCustomFirmwares(firmwares);
      setDownloadedFirmwares(prev => prev.filter(fw => firmwares.includes(fw)));
    } catch (err) {
      showError("Could not load custom firmware", err);
    }
  };

  const fetchGithubReleases = async () => {
    setIsFetchingGithub(true);
    try {
      const release = await core.invoke<ProjectFirmwareList>("list_project_firmwares");
      setGithubFirmwares(release.firmwares);
      setGithubTag(release.tag);
      setShowGithubDialog(true);
    } catch (err) {
      showError("Could not fetch firmware from GitHub", err);
    } finally {
      setIsFetchingGithub(false);
    }
  };
  useEffect(() => {
    if (newFirmwareName) {
      const exists = customFirmwares.some(fw =>
        fw.toLowerCase() === `${newFirmwareName}.bin`.toLowerCase()
      );
      setIsFirmwareExists(exists);
    } else {
      setIsFirmwareExists(false);
    }
  }, [newFirmwareName, customFirmwares]);
  const handleGithubFirmwareSelect = async (url: string, name: string) => {
    try {
      setDownloadingFirmware(name);
      setOutput(`Downloading ${name}...`);

      await core.invoke<string>("download_and_save_firmware", {
        url,
        name,
        tag: githubTag
      });

      await loadCustomFirmwares();
      setDownloadedFirmwares(prev => [...prev, name]);
      setShowGithubDialog(false);
      setOutput('');
    } catch (err) {
      showError(`Could not download ${name}`, err);
      setOutput('');
    } finally {
      setDownloadingFirmware(null);
    }
  };

  const handleFirmwareTypeChange = (type: string) => {
    setFirmwareType(type);
    setIsFlashed(false);
    if (type) {
      setShowPopover(true);
      setFlashStatus('');
      setOutput(CHORDS_FILES[type] ? chordsNotice : '');
    }
  };

  const handleFlash = async (customFirmwareName?: string) => {
    const firmwareToFlash = customFirmwareName || firmwareType;
    console.log(firmwareToFlash);
    if (!selectedPort) {
      showError("Select a serial port first.");
      return;
    }

    let file = "";
    let isCustom = false;

    const chordsFile = CHORDS_FILES[firmwareToFlash];
    if (chordsFile) {
      if (!chordsSync) {
        showError(CHORDS_STILL_CHECKING_ERROR);
        return;
      }
      const status = chordsSync.firmwares.find(f => f.file === chordsFile);
      if (!status?.available) {
        showError(`Chords ${firmwareToFlash} firmware is not downloaded yet. Connect to the internet and restart the app.`);
        return;
      }
      file = chordsFile;
    } else {
      file = firmwareToFlash;
      isCustom = true;
    }

    setIsFlashing(true);
    setFlashStatus('');
    setFlashStage('');
    setNextStep('');

    // Notes shown above the flash result, e.g. that a project firmware was just updated.
    let notes = "";
    if (isCustom) {
      setFlashStage("Checking...");
      setOutput("Checking for firmware updates...");
      try {
        const update = await core.invoke<ProjectUpdate>("ensure_latest_project", { name: file });
        if (update.status === "updated") {
          notes = `Updated ${file} from ${update.previousTag} to ${update.tag}.\n`;
        } else if (update.status === "failed") {
          notes = `Could not update ${file}: ${update.error}. Flashing the saved copy.\n`;
        }
      } catch (err) {
        notes = `Could not check for updates: ${String(err)}\n`;
      }
    }

    setFlashStage("Connecting...");
    setOutput(`${notes}Flashing firmware, please wait...`);

    try {
      const result = await core.invoke<{ message: string; nextStep: string }>("flash_firmware", {
        portname: selectedPort,
        file: file,
        iscustom: isCustom
      });
      setOutput(`${notes}${result.message}`);
      setNextStep(result.nextStep);
      setFlashStatus('success');
      setIsFlashed(true);
    } catch (err) {
      const details = String(err);
      console.warn("Flash failed:", err);
      showError("Flashing failed", details.split("\n")[0]);
      setOutput(`${notes}${details}`);
      setFlashStatus('error');
      setIsFlashed(false);
    } finally {
      setIsFlashing(false);
      setFlashStage('');
    }
  };

  const handleFileUpload = async () => {
    if (!selectedFile || !newFirmwareName) {
      showError("Select a file and enter a name.");
      return;
    }
    const arrayBuffer = await selectedFile.arrayBuffer();
    const bytes = new Uint8Array(arrayBuffer);

    setIsUploading(true);
    setOutput('');
    setFlashStatus('');
    try {
      const firmwareName = await core.invoke<string>("save_custom_firmware", {
        name: newFirmwareName,
        data: Array.from(bytes)
      });

      await loadCustomFirmwares();
      return firmwareName; // Return the firmware name
    } catch (err) {
      showError("Could not add firmware", err);
      throw err;
    } finally {
      setIsUploading(false);
    }
  };

  const handleFileChange = (file: File | null) => {
    setSelectedFile(file);
    if (file) {
      // Set the default name to the filename without .bin extension
      const fileName = file.name.replace(/\.bin$/i, '');
      setNewFirmwareName(fileName);
    }
  };

  const handleDeleteFirmware = (filename: string) => {
    setDialog({
      message: `Are you sure you want to delete ${filename}?`,
      onConfirm: () => deleteFirmware(filename),
    });
  };

  const deleteFirmware = async (filename: string) => {
    try {
      await core.invoke<void>("delete_custom_firmware", { filename });
      await loadCustomFirmwares();
      setDownloadedFirmwares(prev => prev.filter(fw => fw !== filename));
    } catch (err) {
      showError(`Could not delete ${filename}`, err);
    }
  };

  const closePopover = () => {
    setShowPopover(false);
    setFirmwareType('');
    setOutput('');
    setFlashStatus('');
    setIsFlashed(false);
  };

  const closeUploadDialog = () => {
    setShowUploadDialog(false);
    setOutput('');
    setFlashStatus('');
  };

  const getFirmwareIcon = (type: string) => {
    switch (type) {
      case "BLE":
        return <Bluetooth className="mr-2" />;
      case "Serial":
        return <Usb className="mr-2" />;
      case "WiFi":
        return <Wifi className="mr-2" />;
      default:
        return <Cpu className="mr-2" />;
    }
  };

  const handleClick = async (url: string) => {
    await open(url);
  };

  const getStatusColor = () => {
    if (flashStatus === 'success') return 'bg-green-50 dark:bg-green-900/30 border-green-200 dark:border-green-800 text-green-800 dark:text-green-200';
    if (flashStatus === 'error') return 'bg-red-50 dark:bg-red-900/30 border-red-200 dark:border-red-800 text-red-800 dark:text-red-200';
    return 'bg-gray-50 dark:bg-gray-800 border-gray-200 dark:border-gray-700 text-gray-800 dark:text-gray-200';
  };

  const getStatusIcon = () => {
    if (flashStatus === 'success') return <CheckCircle className="h-5 w-5 text-green-500 dark:text-green-400" />;
    if (flashStatus === 'error') return <AlertCircle className="h-5 w-5 text-red-500 dark:text-red-400" />;
    if (downloadingFirmware) return <RefreshCw className="h-5 w-5 text-blue-500 dark:text-blue-400 animate-spin" />;
    return null;
  };

  // Result of the last action. After a successful flash, the outcome and the
  // next step (reset/unplug) are shown as two separate blocks so it is clear
  // what is done and what the user still has to do.
  const renderStatus = () => {
    if (!output) return null;
    const flashed = flashStatus === 'success' && isFlashed;
    return (
      <div className="mt-4 space-y-3">
        <div className={`border rounded-md p-3 ${getStatusColor()} transition-colors duration-200`}>
          <div className="flex items-start gap-2">
            <span className="flex-shrink-0">{getStatusIcon()}</span>
            <div className="flex-1 min-w-0 max-h-48 overflow-auto">
              {flashed && <p className="text-sm font-semibold mb-1">Firmware flashed successfully</p>}
              <p className="text-sm whitespace-pre-wrap break-words">{output}</p>
            </div>
          </div>
        </div>
        {flashed && nextStep && (
          <div className="border rounded-md p-3 bg-blue-50 dark:bg-blue-900/20 border-blue-200 dark:border-blue-800 text-blue-900 dark:text-blue-100">
            <div className="flex items-start gap-2">
              <Lightbulb className="h-5 w-5 flex-shrink-0 text-blue-600 dark:text-blue-400" />
              <div className="flex-1 min-w-0">
                <p className="text-sm font-semibold mb-1">Next step</p>
                <p className="text-sm">{nextStep}</p>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-900">
      <div ref={contentRef} className="max-w-4xl mx-auto p-3">

        <div className="bg-white dark:bg-gray-800 rounded-lg shadow-md border border-gray-200 dark:border-gray-700 p-6 ">
          <div className="flex justify-between items-center mb-4">
            <h2 className="flex items-center text-2xl font-semibold text-gray-900 dark:text-white gap-2">
              <Link href="/" target="_blank" rel="noopener noreferrer">
                <div className="font-rancho font-bold text-2xl duration-300 bg-gradient-to-r from-pink-500 via-purple-500 to-blue-500 text-transparent bg-clip-text">
                  Chords
                </div>
              </Link>Firmware </h2>
            <div className="flex gap-2">
              <button
                onClick={fetchGithubReleases}
                disabled={isFetchingGithub}
                className="flex items-center cursor-pointer gap-2 px-3 py-1 bg-gray-600 hover:bg-gray-700 dark:bg-gray-500 dark:hover:bg-gray-600 text-white rounded-md text-sm transition-colors"
              >
                {isFetchingGithub ? (
                  <RefreshCw className="animate-spin h-4 w-4" />
                ) : (
                  <>
                    <Github className="h-4 w-4" /> Get from GitHub
                  </>
                )}
              </button>
              <button
                onClick={() => {
                  setShowUploadDialog(true);
                  setOutput("");
                  setNewFirmwareName("");
                  setSelectedFile(null);
                }}
                className="flex items-center cursor-pointer gap-2 px-3 py-1 bg-blue-600 hover:bg-blue-700 text-white rounded-md text-sm transition-colors"
              >
                <Plus size={16} /> Add Custom Firmware
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {[
              { type: "BLE", title: "Bluetooth LE", description: "For wireless Bluetooth LE connectivity" },
              { type: "Serial", title: "Serial", description: "For direct wired USB serial connections " },
              { type: "WiFi", title: "WiFi", description: "For wireless WiFi network connectivity" }
            ].map((option) => (
              <div
                key={option.type}
                onClick={() => handleFirmwareTypeChange(option.type)}
                className="group relative p-[2px] rounded-lg bg-gradient-to-r from-pink-500 via-purple-500 to-blue-500 transition-all duration-300 "
              >
                <div
                  className={`relative rounded-lg p-4 cursor-pointer transition-all duration-200 border ${firmwareType === option.type
                    ? 'border-blue-500 ring-2 ring-blue-200 dark:ring-blue-400/30 bg-blue-50 dark:bg-blue-900/20'
                    : 'border-transparent bg-white dark:bg-gray-700 hover:bg-gray-50 dark:hover:bg-gray-600'
                    }`}
                >
                  <div className="flex items-center text-gray-900 dark:text-white">
                    {getFirmwareIcon(option.type)}
                    <span className="font-medium">{option.title}</span>
                  </div>
                  <p className="text-gray-600 dark:text-gray-400 text-sm mt-2">{option.description}</p>
                </div>
              </div>
            ))}
          </div>

          <div className='flex w-full items-center gap-2 p-2 bg-blue-50 dark:bg-blue-900/20 rounded-lg border border-blue-200 dark:border-blue-800 mt-4 '>
            <span className="text-gray-900 dark:text-white text-sm pl-2">Visualise your bio-potential signals on</span>

            <button
              onClick={() => handleClick("https://chords.upsidedownlabs.tech/stream")}
              className="flex items-center gap-2 px-3 py-1 bg-blue-600 hover:bg-blue-700 text-white rounded-md text-sm transition-colors cursor-pointer "
            >
              Chords-Web (recommended)
            </button>

            <button
              onClick={() => handleClick("https://github.com/upsidedownlabs/Chords-Python")}
              className="flex items-center gap-2 px-3 py-1 bg-blue-600 hover:bg-blue-700 text-white rounded-md text-sm transition-colors cursor-pointer"
            >
              Chords-Python
            </button>
          </div>

          <div
            ref={customFirmwares.length === 0 ? measureEmptyCustomSection : undefined}
            style={customSectionMinHeight ? { minHeight: customSectionMinHeight } : undefined}
          >
          {customFirmwares.length > 0 ? (
            <>
              <div className="border-t border-gray-300 dark:border-gray-600 my-4"></div>
              <h3 className="text-lg font-medium text-gray-900 dark:text-white mb-4">Custom Firmwares</h3>
              {/* Fixed-height rows; after two rows (6 firmwares) the list scrolls
                  inside instead of growing the page/window. p-1/-m-1 keeps the
                  selected card's ring from being clipped by the scroll box. */}
              <div className={`grid grid-cols-1 md:grid-cols-3 gap-4 auto-rows-[88px] p-1 -m-1 ${customFirmwares.length > 6 ? 'max-h-[200px] overflow-y-auto pr-3 firmware-scroll' : ''}`}>
                {customFirmwares.map((fw) => (
                  <div
                    key={fw}
                    onClick={() => handleFirmwareTypeChange(fw)}
                    className={`border rounded-lg p-4 cursor-pointer transition-all duration-200 hover:shadow-md ${firmwareType === fw
                      ? 'border-blue-500 ring-2 ring-blue-200 dark:ring-blue-400/30 bg-blue-50 dark:bg-blue-900/20'
                      : 'border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 hover:bg-gray-50 dark:hover:bg-gray-600'
                      }`}
                  >
                    <div className="flex justify-between items-center">
                      <div
                        className="flex items-center w-full min-w-0 text-gray-900 dark:text-white"
                        title={fw.slice(0, -4)}
                      >
                        <Cpu className="mr-2 flex-shrink-0" />
                        <span className="font-medium truncate">{fw.slice(0, -4)}</span>
                      </div>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDeleteFirmware(fw);
                          setIsFlashed(false);
                        }}
                        className="text-red-500 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300 p-1 ml-2 flex-shrink-0 transition-colors"
                        title="Delete firmware"
                      >
                        <Trash2 size={16} />
                      </button>
                    </div>
                    <p className="text-gray-600 dark:text-gray-400 text-sm mt-2">Custom firmware</p>
                  </div>
                ))}
              </div>
            </>
          ) : (
            <>
              <h3 className="text-lg font-medium text-gray-900 dark:text-white mb-2 mt-4">Custom Firmwares</h3>
              <div className="bg-gray-50 dark:bg-gray-800 rounded-lg p-6 border border-gray-200 dark:border-gray-700">
                <div className="mb-4 p-2 bg-red-50 dark:bg-red-900/20 rounded-lg border border-red-200 dark:border-red-800">
                  <div className="flex items-center space-x-2">
                    <div className="w-2 h-2 bg-red-500 rounded-full"></div>
                    <p className="text-black dark:text-white text-sm font-medium">
                      No custom firmwares added, once added, your custom firmwares will appear here for flashing.
                    </p>
                  </div>
                </div>

                <div className="space-x-6 flex">
                  <div className="bg-white dark:bg-gray-700 rounded-lg p-4 border border-gray-200 dark:border-gray-600">
                    <div className="flex items-start space-x-3">
                      <div className="flex-shrink-0 w-8 h-8 bg-blue-100 dark:bg-blue-900 rounded-full flex items-center justify-center">
                        <span className="text-blue-600 dark:text-blue-200 font-semibold text-sm">1</span>
                      </div>
                      <div>
                        <h5 className="font-medium text-gray-900 dark:text-white mb-2">
                          NPG Lite Firmwares from GitHub
                        </h5>
                        <p className="text-gray-600 dark:text-gray-400 text-sm">
                          Click on <span className="font-semibold text-blue-600 dark:text-blue-400 cursor-pointer"> <a
                            rel="noopener noreferrer"
                            onClick={fetchGithubReleases}
                          >
                            <Github className="h-4 w-4 inline" /> Get from GitHub
                          </a></span> button.
                          A popover will show with a list of available firmwares. You can download any firmware from the list,
                          and it will be automatically added to your custom firmwares.
                        </p>
                      </div>
                    </div>
                  </div>

                  <div className="bg-white dark:bg-gray-700 rounded-lg p-4 border border-gray-200 dark:border-gray-600">
                    <div className="flex items-start space-x-3">
                      <div className="flex-shrink-0 w-8 h-8 bg-green-100 dark:bg-green-900 rounded-full flex items-center justify-center">
                        <span className="text-green-600 dark:text-green-400 font-semibold text-sm">2</span>
                      </div>
                      <div>
                        <h5 className="font-medium text-gray-900 dark:text-white mb-2">
                          Upload Your Custom ESP32 Binary
                        </h5>
                        <p className="text-gray-600 dark:text-gray-400 text-sm">
                          Click on <span className="font-semibold text-green-600 dark:text-green-400 cursor-pointer"><a
                            rel="noopener noreferrer"
                            onClick={() => setShowUploadDialog(true)}
                          >
                            <Plus size={16} className="inline" /> Add Custom Firmware
                          </a></span> button.
                          A popover will appear where you can upload your binary file from your system.
                          Give it a custom name and click<span className="font-semibold text-green-600 dark:text-green-400">&quot;Add Firmware&quot;</span>
                          to add it.
                        </p>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </>
          )}
          </div>
        </div>

        {showUploadDialog && (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
            <div className="bg-white dark:bg-gray-800 rounded-lg shadow-xl max-w-md w-full border border-gray-200 dark:border-gray-700">
              <div className="border-b border-gray-200 dark:border-gray-700 p-4 flex justify-between items-center">
                <h2 className="text-xl font-semibold text-gray-900 dark:text-white">
                  Add Custom Firmware
                </h2>
                <button
                  onClick={closeUploadDialog}
                  className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 transition-colors cursor-pointer"
                  disabled={isUploading}
                >
                  <X className="h-5 w-5" />
                </button>
              </div>

              <div className="p-6 text-gray-900 dark:text-white">
                <div className="mb-4">
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                    Firmware File (.bin)
                  </label>
                  <div className="flex items-center">
                    <label className={`flex items-center px-4 py-2 border rounded-md cursor-pointer transition-colors ${isUploading
                      ? 'bg-gray-100 dark:bg-gray-700 border-gray-300 dark:border-gray-600 text-gray-400 dark:text-gray-500 cursor-not-allowed'
                      : 'bg-gray-100 dark:bg-gray-700 border-gray-300 dark:border-gray-600 hover:bg-gray-200 dark:hover:bg-gray-600 text-gray-900 dark:text-white'
                      }`}>
                      <Upload className="h-5 w-5 mr-2" />
                      {selectedFile ? selectedFile.name : "Choose File"}
                      <input
                        type="file"
                        accept=".bin"
                        onChange={(e) => !isUploading && handleFileChange(e.target.files?.[0] || null)}
                        className="hidden"
                        disabled={isUploading}
                      />
                    </label>
                  </div>
                </div>

                <div className="mb-4">
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                    Firmware Name
                  </label>
                  <input
                    type="text"
                    value={newFirmwareName}
                    onChange={(e) => setNewFirmwareName(e.target.value)}
                    placeholder="e.g., MyCustomFirmware"
                    className="w-full border border-gray-300 dark:border-gray-600 rounded-md p-2 focus:ring-blue-500 focus:border-blue-500 bg-white dark:bg-gray-700 text-gray-900 dark:text-white placeholder-gray-500 dark:placeholder-gray-400"
                    disabled={isUploading}
                  />
                </div>
                {isFirmwareExists && (
                  <div className="my-2 p-2 bg-red-50 dark:bg-red-900/20 rounded-lg border border-red-200 dark:border-red-800">
                    <div className="flex items-center space-x-2">
                      <p className="pl-2 text-red-800 dark:text-red-200 text-sm">
                        A firmware with this name already exists. Adding it again will overwrite the existing firmware.
                      </p>
                    </div>
                  </div>
                )}

                {renderStatus()}

                <div className="flex justify-end mt-6 space-x-3">
                  <button
                    onClick={closeUploadDialog}
                    className="px-4 py-2 border cursor-pointer border-gray-300 dark:border-gray-600 rounded-md text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
                    disabled={isUploading}
                  >
                    Cancel
                  </button>

                  <button
                    onClick={async () => {
                      try {
                        await handleFileUpload();
                        // Just add it to the list; the user flashes it from there.
                        closeUploadDialog();
                      } catch {
                        // Already shown as a toast by handleFileUpload.
                      }
                    }}
                    disabled={isUploading || !selectedFile || !newFirmwareName}
                    className={`px-4 py-2 rounded-md flex items-center transition-colors ${isUploading || !selectedFile || !newFirmwareName
                      ? 'bg-gray-400 cursor-not-allowed'
                      : 'bg-blue-600 hover:bg-blue-700 cursor-pointer'
                      } text-white`}
                  >
                    {isUploading ? (
                      <>
                        <RefreshCw className="animate-spin h-4 w-4 mr-2" />
                        Adding...
                      </>
                    ) : (
                      'Add Firmware'
                    )}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
        {/* Other dialogs (showPopover, showGithubDialog) remain the same */}
        {showPopover && (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
            <div className="bg-white dark:bg-gray-800 rounded-lg shadow-xl max-w-md w-full border border-gray-200 dark:border-gray-700">
              <div className="border-b border-gray-200 dark:border-gray-700 p-4 flex justify-between items-center">
                <div className="flex text-gray-900 dark:text-white items-center">
                  {getFirmwareIcon(firmwareType)}
                  <h2 className="text-xl font-semibold">
                    Flash {["BLE", "Serial", "WiFi"].includes(firmwareType) ? firmwareType : "Custom"} Firmware
                  </h2>
                </div>
                <button
                  onClick={closePopover}
                  className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 transition-colors"
                >
                  <X className="h-5 w-5" />
                </button>
              </div>

              <div className="p-6 text-gray-900 dark:text-white">
                <div className="mb-4">
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                    Select Serial Port
                  </label>
                  <div className="flex">
                    <div className="relative flex-grow">
                      <select
                        onChange={e => {
                          setSelectedPort(e.target.value);
                          setIsFlashed(false);
                        }} value={selectedPort}
                        className="border border-gray-300 dark:border-gray-600 rounded-l-md pl-3 pr-8 py-2.5 focus:ring-blue-500 focus:border-blue-500 bg-[#f4f4f4] text-black appearance-none w-full"
                        disabled={isFlashing}
                      >
                        <option value="">-- Select Port --</option>
                        {ports.map((p) => <option key={p} value={p}>{p}</option>)}
                      </select>
                      <svg aria-hidden="true" width="8" height="4" viewBox="0 0 8 4" className="pointer-events-none absolute right-[10px] top-1/2 -translate-y-1/2"><path d="M0 0h8L4 4z" fill="#2e3436" /></svg>
                    </div>
                    <button
                      onClick={refreshPorts}
                      className="bg-gray-100 dark:bg-gray-700 border border-l-0 border-gray-300 dark:border-gray-600 rounded-r-md px-3 hover:bg-gray-200 dark:hover:bg-gray-600 transition-colors"
                      disabled={isFlashing || isRefreshing}
                    >
                      <RefreshCw className={`h-5 w-5 text-gray-600 dark:text-gray-400 ${isRefreshing ? 'animate-spin' : ''}`} />
                    </button>
                  </div>
                </div>

                {renderStatus()}

                <div className="flex justify-end space-x-3 mt-6">
                  {isFlashed ? (
                    // Flashing is finished: nothing left to cancel, just close.
                    <button onClick={closePopover} className="w-44 px-4 py-2 rounded-md flex items-center justify-center whitespace-nowrap bg-blue-600 hover:bg-blue-700 text-white cursor-pointer transition-colors">
                      Done
                    </button>
                  ) : (
                    <>
                      <button
                        onClick={closePopover}
                        className="px-4 py-2 border cursor-pointer border-gray-300 dark:border-gray-600 rounded-md text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
                        disabled={isFlashing}
                      >
                        Cancel
                      </button>

                      <button
                        onClick={() => handleFlash()}
                        disabled={isFlashing}
                        className={`w-44 px-4 py-2 rounded-md flex items-center justify-center whitespace-nowrap tabular-nums transition-colors ${!selectedPort || isFlashing
                            ? 'bg-gray-400 cursor-not-allowed'
                            : 'bg-green-600 hover:bg-green-700 cursor-pointer'
                          } text-white`}
                      >
                        {isFlashing ? (
                          <>
                            <RefreshCw className="animate-spin h-4 w-4 mr-2" />
                            {flashStage || 'Flashing...'}
                          </>
                        ) : flashStatus === 'error' ? (
                          'Try Again'
                        ) : (
                          'Flash Firmware'
                        )}
                      </button>
                    </>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {showGithubDialog && (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
            <div className="bg-white dark:bg-gray-800 rounded-lg shadow-xl max-w-md w-full mx-4 border border-gray-200 dark:border-gray-700 max-h-[90vh] flex flex-col">
              <div className="border-b border-gray-200 dark:border-gray-700 p-4 flex justify-between items-center flex-shrink-0">
                <div>
                  <h2 className="text-xl font-semibold text-gray-900 dark:text-white">Select Firmware from GitHub</h2>
                </div>
                <button
                  onClick={() => {
                    setShowGithubDialog(false);
                  }}
                  className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 transition-colors"
                >
                  <X className="h-5 w-5" />
                </button>
              </div>

              <div className="p-6 text-gray-900 dark:text-white overflow-y-auto flex-1 min-h-0">
                {githubFirmwares.length === 0 ? (
                  <div className="text-center">
                    <p className="text-gray-600 dark:text-gray-400 mb-4">No firmware files found in the latest release.</p>
                    <button
                      onClick={fetchGithubReleases}
                      className="flex items-center gap-2 px-3 py-1 bg-gray-600 hover:bg-gray-700 dark:bg-gray-500 dark:hover:bg-gray-600 text-white rounded-md text-sm mx-auto transition-colors"
                    >
                      <RefreshCw className="h-4 w-4" /> Refresh
                    </button>
                  </div>
                ) : (
                  <div className="space-y-2">
                    {githubFirmwares.map((fws, index) => {
                      const [name, url] = fws;
                      const isDownloading = downloadingFirmware === name;
                      const isDownloaded = downloadedFirmwares.includes(name) && customFirmwares.includes(name);

                      return (
                        <div
                          key={index}
                          className={`border border-gray-300 dark:border-gray-600 rounded-lg p-3 cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-700 flex justify-between items-center transition-colors ${isDownloading ? 'bg-blue-50 dark:bg-blue-900/20' : ''
                            } ${isDownloaded ? 'border-green-300 dark:border-green-700' : ''
                            }`}
                          onClick={() => !isDownloading && !isDownloaded && handleGithubFirmwareSelect(url, name)}
                        >
                          <div className="flex items-center flex-1 min-w-0" title={name || 'Default Name'}>
                            {isDownloading ? (
                              <RefreshCw className="h-5 w-5 mr-2 flex-shrink-0 text-blue-600 dark:text-blue-400 animate-spin" />
                            ) : isDownloaded ? (
                              <CheckCircle className="h-5 w-5 mr-2 flex-shrink-0 text-green-600 dark:text-green-400" />
                            ) : (
                              <Download className="h-5 w-5 mr-2 flex-shrink-0 text-blue-600 dark:text-blue-400" />
                            )}
                            <span className="text-gray-900 dark:text-white truncate">{name || 'Default Name'}</span>
                          </div>
                          {isDownloading ? (
                            <span className="text-sm ml-2 flex-shrink-0 whitespace-nowrap text-blue-600 dark:text-blue-400">Downloading...</span>
                          ) : isDownloaded ? (
                            <span className="text-sm ml-2 flex-shrink-0 whitespace-nowrap text-green-600 dark:text-green-400">Downloaded</span>
                          ) : (
                            <ArrowRight className="h-5 w-5 text-gray-400 dark:text-gray-500 flex-shrink-0 ml-2" />
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {toasts.length > 0 && (
          <div className="fixed bottom-4 right-4 z-[70] flex flex-col gap-2 w-full max-w-sm" role="alert" aria-live="assertive">
            {toasts.map(t => (
              <div key={t.id} className="flex items-start gap-2 p-3 rounded-md shadow-lg border bg-red-50 dark:bg-red-900 border-red-200 dark:border-red-800 text-red-800 dark:text-red-50">
                <AlertCircle className="h-5 w-5 flex-shrink-0 text-red-500 dark:text-red-300" />
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-semibold">{t.title}</p>
                  {t.message && <p className="text-sm mt-1 break-words">{t.message}</p>}
                </div>
                <button
                  onClick={() => dismissToast(t.id)}
                  className="flex-shrink-0 cursor-pointer text-red-500 hover:text-red-700 dark:text-red-300 dark:hover:text-white transition-colors"
                  aria-label="Dismiss"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            ))}
          </div>
        )}

        {dialog && (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-[60]">
            <div className="bg-white dark:bg-gray-800 rounded-lg shadow-xl max-w-sm w-full border border-gray-200 dark:border-gray-700 p-6">
              <p className="text-gray-900 dark:text-white break-words">{dialog.message}</p>
              <div className="flex justify-end space-x-3 mt-6">
                {dialog.onConfirm && (
                  <button
                    onClick={() => setDialog(null)}
                    className="px-4 py-2 border cursor-pointer border-gray-300 dark:border-gray-600 rounded-md text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
                  >
                    Cancel
                  </button>
                )}
                <button
                  onClick={() => {
                    const onConfirm = dialog.onConfirm;
                    setDialog(null);
                    onConfirm?.();
                  }}
                  className={`px-4 py-2 rounded-md text-white cursor-pointer transition-colors ${dialog.onConfirm ? 'bg-red-600 hover:bg-red-700' : 'bg-blue-600 hover:bg-blue-700'}`}
                >
                  {dialog.onConfirm ? 'Delete' : 'OK'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}