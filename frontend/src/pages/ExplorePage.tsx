import { useState, useCallback, useMemo, useEffect, useRef, memo, Fragment } from 'react'
import { useDropzone } from 'react-dropzone'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import Plot from 'react-plotly.js'
import toast from 'react-hot-toast'
import { uploadRds, getGeneExpression, startDGE, getDgeStatus, cancelDGE, listDgeCache, loadDgeCacheEntry, deleteDgeCacheEntry, listPresets, loadPreset, presetDownloadUrl, startPathwayAnalysis, getPathwayResult, cancelPathwayAnalysis, startCellChat, getCellChatStatus, cancelCellChat, getCacheStatus, startCacheBuild, listExprCache, deleteExprCache, startSubcluster, getSubclusterStatus, cancelSubcluster, listSubclusterCache, loadSubclusterCacheEntry, deleteSubclusterCacheEntry, downloadSubclusterRds, saveSubclusterAsPreset, fetchCellChatReport, startModuleScore, getModuleScoreStatus, cancelModuleScore, startRecluster, getReclusterStatus, cancelRecluster, listPathwayCache, loadPathwayCacheEntry, deletePathwayCacheEntry, listRemote, startRemoteLoad, getRemoteLoadStatus, cancelRemoteLoad, listDatahubProducts, DatahubProducts, DatahubProduct, DatahubS3Target, RemoteCreds, RemoteListing, RemoteLoadStatus, SeuratMeta, DGEResult, DgeCacheEntry, PresetProject, SubclusterResult, SubclusterCacheEntry, SubclusterIntegration, ReclusterResult, PathwayCacheEntry, ExprCacheEntry, getGeneSummary, GeneSummary } from '../api/explore'
import { RFigureButton, buildEmbeddingSpec, buildFeatureSpec, buildDistributionSpec, buildHeatmapSpec, buildVolcanoSpec, buildDotplotSpec, buildMarkerDotplotSpec } from '../components/RFigureExport'

// ── Colour scales ──────────────────────────────────────────────────────────────
const CAT_COLORS = [
  '#6366f1','#f59e0b','#10b981','#ef4444','#3b82f6','#8b5cf6',
  '#ec4899','#14b8a6','#f97316','#84cc16','#06b6d4','#a855f7',
]

function catColorMap(vals: string[]): Record<string, string> {
  const unique = [...new Set(vals)]
  return Object.fromEntries(unique.map((v, i) => [v, CAT_COLORS[i % CAT_COLORS.length]]))
}

// ── Cache build button (Feature Plot / Violin Plot) ─────────────────────────
function useCacheBuild(sessionId: string, assay: string, slot: string) {
  const [building, setBuilding] = useState(false)
  const [message,  setMessage]  = useState<string | null>(null)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  // Stale "ready"/"exists" messages must not survive a change of target pair —
  // otherwise switching assay/slot after a successful cache leaves a misleading
  // "already cached" message on screen for a pair that was never built.
  useEffect(() => {
    setBuilding(false)
    setMessage(null)
    return () => {
      if (pollRef.current) clearInterval(pollRef.current)
      pollRef.current = null
    }
  }, [sessionId, assay, slot])

  async function start() {
    setMessage(null)
    try {
      const res = await startCacheBuild(sessionId, assay, slot)
      if (res.status === 'exists') {
        setMessage(res.message)
        toast(res.message, { icon: 'ℹ️' })
        return
      }
      // 'started' (we kicked it off) or 'building' (someone else already did) — wait for it either way
      setBuilding(true)
      toast(res.message, { icon: '⏳' })
      if (pollRef.current) clearInterval(pollRef.current)
      pollRef.current = setInterval(async () => {
        try {
          const s = await getCacheStatus(sessionId, assay, slot)
          if (s.status === 'ready') {
            clearInterval(pollRef.current!)
            pollRef.current = null
            setBuilding(false)
            const msg = `Cache for ${assay}/${slot} is ready.`
            setMessage(msg)
            toast.success(msg)
          }
        } catch {
          clearInterval(pollRef.current!)
          pollRef.current = null
          setBuilding(false)
        }
      }, 5000)
    } catch (e: any) {
      setBuilding(false)
      const msg = e.response?.data?.detail || 'Failed to start cache build'
      setMessage(msg)
      toast.error(msg)
    }
  }

  return { building, message, start }
}

function CacheBuildButton({ sessionId, assay, slot }: { sessionId: string; assay: string; slot: string }) {
  const { building, message, start } = useCacheBuild(sessionId, assay, slot)
  return (
    <>
      <button onClick={start} disabled={building}
        title={`Pre-compute and cache expression data for assay "${assay}", slot "${slot}"`}
        className="text-sm text-indigo-600 border border-indigo-200 hover:bg-indigo-50 px-3 py-2 rounded-lg disabled:opacity-50 whitespace-nowrap">
        {building ? 'Caching…' : `Cache ${assay}/${slot}`}
      </button>
      {message && <span className="text-xs text-slate-500">{message}</span>}
    </>
  )
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return `${v.toFixed(1)} ${units[i]}`
}

// ── Cache manager (lists cached assay/slot pairs on disk, lets user delete one or all) ──
function CacheManagerButton({ sessionId, onChanged }: { sessionId: string; onChanged?: () => void }) {
  const [open, setOpen] = useState(false)
  const [entries, setEntries] = useState<ExprCacheEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [deletingKey, setDeletingKey] = useState<string | null>(null)
  const boxRef = useRef<HTMLDivElement>(null)

  async function refresh() {
    setLoading(true)
    try {
      setEntries(await listExprCache(sessionId))
    } catch {
      toast.error('Failed to load cache list')
    } finally {
      setLoading(false)
    }
  }

  function toggleOpen() {
    setOpen(v => {
      const next = !v
      if (next) refresh()
      return next
    })
  }

  // Close on outside click
  useEffect(() => {
    if (!open) return
    function onClick(e: MouseEvent) {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onClick)
    return () => document.removeEventListener('mousedown', onClick)
  }, [open])

  async function deleteOne(entry: ExprCacheEntry) {
    const key = `${entry.assay}/${entry.slot}`
    if (!window.confirm(`Delete cached expression data for ${key}? You'll need to rebuild it to view gene expression for this assay/slot again.`)) return
    setDeletingKey(key)
    try {
      await deleteExprCache(sessionId, entry.assay, entry.slot)
      toast.success(`Deleted cache for ${key}`)
      await refresh()
      onChanged?.()
    } catch {
      toast.error(`Failed to delete cache for ${key}`)
    } finally {
      setDeletingKey(null)
    }
  }

  async function deleteAll() {
    if (!window.confirm(`Delete all ${entries.length} cached expression pair(s) for this file? You'll need to rebuild them to view gene expression again.`)) return
    setDeletingKey('__all__')
    try {
      const res = await deleteExprCache(sessionId)
      toast.success(`Deleted ${res.removed} cache file(s)`)
      await refresh()
      onChanged?.()
    } catch {
      toast.error('Failed to delete cache')
    } finally {
      setDeletingKey(null)
    }
  }

  return (
    <div className="relative" ref={boxRef}>
      <button onClick={toggleOpen}
        className="text-xs text-slate-400 hover:text-slate-600 border border-slate-200 hover:border-slate-300 px-2 py-1 rounded-md whitespace-nowrap">
        Manage cache
      </button>
      {open && (
        <div className="absolute right-0 top-full mt-1 z-20 w-80 bg-white border border-slate-200 rounded-lg shadow-lg text-xs">
          <div className="flex items-center justify-between px-3 py-2 border-b border-slate-100">
            <span className="font-medium text-slate-700">Expression cache</span>
            {entries.length > 0 && (
              <button onClick={deleteAll} disabled={deletingKey !== null}
                className="text-red-500 hover:text-red-600 font-medium disabled:opacity-50">
                {deletingKey === '__all__' ? 'Deleting…' : 'Delete all'}
              </button>
            )}
          </div>
          <div className="max-h-64 overflow-auto divide-y divide-slate-100">
            {loading ? (
              <p className="px-3 py-3 text-slate-400 italic">Loading…</p>
            ) : entries.length === 0 ? (
              <p className="px-3 py-3 text-slate-400 italic">No cached expression data for this file.</p>
            ) : (
              entries.map(entry => {
                const key = `${entry.assay}/${entry.slot}`
                return (
                  <div key={key} className="flex items-center justify-between gap-2 px-3 py-2">
                    <span className="text-slate-600 truncate">
                      {key} <span className="text-slate-400">({formatBytes(entry.size_bytes)})</span>
                    </span>
                    <button onClick={() => deleteOne(entry)} disabled={deletingKey !== null}
                      className="text-slate-400 hover:text-red-500 font-medium disabled:opacity-50 shrink-0">
                      {deletingKey === key ? 'Deleting…' : 'Delete'}
                    </button>
                  </div>
                )
              })
            )}
          </div>
        </div>
      )}
    </div>
  )
}

// ── Sub-components ─────────────────────────────────────────────────────────────
function Sidebar({
  meta, reduction, setReduction, colorBy, setColorBy,
  assay, setAssay, slot, setSlot,
  splitBy, setSplitBy, splitPlots, setSplitPlots,
  selectedClusters, setSelectedClusters,
}: any) {
  const meta_cols = Object.keys(meta.metadata)
  const clusterVals = useMemo(() =>
    [...new Set(meta.metadata[colorBy] ?? [])].sort(), [meta, colorBy])
  const clusterCounts = useMemo(() => {
    const counts: Record<string, number> = {}
    for (const v of (meta.metadata[colorBy] ?? []) as any[]) counts[String(v)] = (counts[String(v)] ?? 0) + 1
    return counts
  }, [meta, colorBy])

  return (
    <div className="w-64 shrink-0 bg-white border-r border-slate-200 overflow-y-auto p-4 space-y-4 text-sm">
      <div>
        <div className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-1">Object</div>
        <div className="text-slate-600">{meta.n_cells.toLocaleString()} cells · {meta.n_features.toLocaleString()} genes</div>
      </div>

      <div>
        <label className="text-xs font-semibold text-slate-400 uppercase tracking-wide">Reduction</label>
        <select value={reduction} onChange={e => setReduction(e.target.value)}
          className="mt-1 w-full border border-slate-300 rounded px-2 py-1 text-sm">
          {Object.keys(meta.reductions).map(r => <option key={r}>{r}</option>)}
        </select>
      </div>

      <div>
        <label className="text-xs font-semibold text-slate-400 uppercase tracking-wide">Colour by</label>
        <select value={colorBy} onChange={e => setColorBy(e.target.value)}
          className="mt-1 w-full border border-slate-300 rounded px-2 py-1 text-sm">
          {meta_cols.map(c => <option key={c}>{c}</option>)}
        </select>
      </div>

      <div>
        <label className="text-xs font-semibold text-slate-400 uppercase tracking-wide">Assay</label>
        <select value={assay} onChange={e => {
          const newAssay = e.target.value
          setAssay(newAssay)
          const raw = meta.assay_slots?.[newAssay]
          const available: string[] = Array.isArray(raw) ? raw : raw ? [raw as string] : []
          if (available.length > 0 && !available.includes(slot)) setSlot(available[0])
        }}
          className="mt-1 w-full border border-slate-300 rounded px-2 py-1 text-sm">
          {meta.assays.map((a: string) => <option key={a}>{a}</option>)}
        </select>
      </div>

      <div>
        <label className="text-xs font-semibold text-slate-400 uppercase tracking-wide">Data slot</label>
        <select value={slot} onChange={e => setSlot(e.target.value)}
          className="mt-1 w-full border border-slate-300 rounded px-2 py-1 text-sm">
          {(() => {
            const raw = meta.assay_slots?.[assay]
            const slots: string[] = Array.isArray(raw) ? raw : raw ? [raw as string] : ['data', 'counts', 'scale.data']
            return slots.map((s: string) => <option key={s}>{s}</option>)
          })()}
        </select>
      </div>

      <div>
        <label className="text-xs font-semibold text-slate-400 uppercase tracking-wide">Split by</label>
        <select value={splitBy} onChange={e => setSplitBy(e.target.value)}
          className="mt-1 w-full border border-slate-300 rounded px-2 py-1 text-sm">
          <option value="">None</option>
          {meta_cols.map(c => <option key={c}>{c}</option>)}
        </select>
        <label className={`mt-1.5 flex items-center gap-1.5 text-xs ${splitBy ? 'text-slate-600 cursor-pointer' : 'text-slate-300'}`}>
          <input type="checkbox" checked={splitPlots} disabled={!splitBy}
            onChange={e => setSplitPlots(e.target.checked)} />
          Also apply to Feature / Violin / Box plots
        </label>
      </div>

      <div>
        <div className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-1">
          Subset clusters
          <button onClick={() => setSelectedClusters(clusterVals)}
            className="ml-2 text-indigo-500 hover:underline font-normal normal-case">all</button>
          <button onClick={() => setSelectedClusters([])}
            className="ml-1 text-indigo-500 hover:underline font-normal normal-case">none</button>
        </div>
        <div className="max-h-48 overflow-y-auto space-y-0.5">
          {clusterVals.map(v => (
            <label key={v} className="flex items-center gap-1.5 cursor-pointer hover:bg-slate-50 px-1 rounded">
              <input type="checkbox" checked={selectedClusters.includes(v)}
                onChange={e => setSelectedClusters((prev: string[]) =>
                  e.target.checked ? [...prev, v] : prev.filter(x => x !== v))} />
              <span className="truncate">{v}</span>
              <span className="ml-auto pl-1 text-xs text-slate-400 tabular-nums shrink-0">
                {(clusterCounts[String(v)] ?? 0).toLocaleString()}
              </span>
            </label>
          ))}
        </div>
      </div>
    </div>
  )
}

// ── UMAP plot ──────────────────────────────────────────────────────────────────
// Same tiering as FP_PANEL_SIZES (Feature Plot) — panels shrink as split-by produces
// more groups so they lay out in a 2x2 / 3x3 / 4-col grid instead of one giant row.
const UMAP_PANEL_SIZES: Record<number, { w: number; h: number; dot: number; fontSize: number }> = {
  1: { w: 1120, h: 1040, dot: 6, fontSize: 14 },
  2: { w: 560, h: 520, dot: 5, fontSize: 13 },
  3: { w: 420, h: 390, dot: 4, fontSize: 12 },
  4: { w: 320, h: 300, dot: 3, fontSize: 11 },
}

function UMAPTab({ meta, reduction, colorBy, splitBy, selectedClusters }: any) {
  const plotRefs = useRef<Record<string, any>>({})
  const [pdfExporting, setPdfExporting] = useState(false)

  const red  = meta.reductions[reduction]
  if (!red) return <p className="text-slate-400 p-8">Reduction not found.</p>

  // Build cell→metadata index so ordering is always correct regardless of reduction
  const metaIndex = useMemo(
    () => Object.fromEntries(meta.cells.map((c: string, i: number) => [c, i])),
    [meta.cells]
  )
  const allColorVals = meta.metadata[colorBy] ?? []
  // Map each cell in THIS reduction to its colorBy value
  const colorVals = red.cells.map((c: string) => allColorVals[metaIndex[c]] ?? '')
  const colorMap  = catColorMap(colorVals)

  const mask   = colorVals.map((v: string) => selectedClusters.includes(v))
  const groups = [...new Set(colorVals.filter((_: string, i: number) => mask[i]))]

  const splitValsAll = splitBy ? (meta.metadata[splitBy] ?? []) : []
  const splitMeta    = splitBy
    ? red.cells.map((c: string) => splitValsAll[metaIndex[c]] ?? '')
    : []
  const splitGroups  = splitBy ? [...new Set(splitMeta)] : [null]
  const panelKeys    = splitGroups.map(g => (g ?? 'all') as string)

  const gridCols = splitGroups.length === 1 ? 1 : splitGroups.length <= 4 ? 2 : splitGroups.length <= 9 ? 3 : 4
  const { w: panelW, h: panelH, dot: panelDot, fontSize: panelFontSize } = UMAP_PANEL_SIZES[gridCols]

  // Fix every split panel's axis range to the full (unsplit) selection's extent —
  // otherwise each panel auto-scales to only its own points, so the same UMAP
  // coordinates land at different pixel positions across panels, making them
  // visually incomparable. Padded by 5% to match Plotly's default autorange margin.
  const axisRange = useMemo(() => {
    const xs = red.x.filter((_: number, i: number) => mask[i])
    const ys = red.y.filter((_: number, i: number) => mask[i])
    if (xs.length === 0) return null
    const [xMin, xMax] = [Math.min(...xs), Math.max(...xs)]
    const [yMin, yMax] = [Math.min(...ys), Math.max(...ys)]
    const xPad = (xMax - xMin) * 0.05 || 1
    const yPad = (yMax - yMin) * 0.05 || 1
    return { x: [xMin - xPad, xMax + xPad], y: [yMin - yPad, yMax + yPad] }
  }, [red, mask])

  const makePlot = (grp: string | null) => {
    const panelKey = grp ?? 'all'
    const traces = groups.map((g: any) => {
      const idx = red.cells
        .map((_: string, i: number) => i)
        .filter((i: number) => mask[i] && colorVals[i] === g && (!grp || splitMeta[i] === grp))
      return {
        type: 'scatter' as const,
        mode: 'markers' as const,
        name: String(g),
        x: idx.map((i: number) => red.x[i]),
        y: idx.map((i: number) => red.y[i]),
        marker: { color: colorMap[g as string], size: panelDot, opacity: 0.85 },
        text: idx.map((i: number) => `${red.cells[i]}<br>${colorBy}: ${g}`),
        hoverinfo: 'text' as const,
      }
    })

    // Centroid label — one boxed annotation per cluster (a plain text trace reads poorly
    // against similarly-coloured points, so give each label a white pill background instead)
    const clusterAnnotations = groups.map((g: any) => {
      const idx = red.cells.map((_: string, i: number) => i)
        .filter((i: number) => mask[i] && colorVals[i] === g && (!grp || splitMeta[i] === grp))
      if (!idx.length) return null
      return {
        x: idx.reduce((s: number, i: number) => s + red.x[i], 0) / idx.length,
        y: idx.reduce((s: number, i: number) => s + red.y[i], 0) / idx.length,
        text: `<b>${String(g)}</b>`,
        showarrow: false,
        font: { size: Math.max(9, panelFontSize - 1), color: '#1e293b', family: 'Arial Black, Arial, sans-serif' },
        bgcolor: 'rgba(255,255,255,0.85)',
        bordercolor: '#94a3b8',
        borderwidth: 1,
        borderpad: 3,
      }
    }).filter(Boolean)

    return (
      <div key={panelKey}>
        {grp && <div className="text-center text-xs text-slate-500 mb-1">{grp}</div>}
        <Plot key={`${reduction}-${panelKey}-${colorBy}`} data={traces} layout={{
          width: panelW, height: panelH,
          title: grp ? undefined : { text: `${reduction} — ${colorBy}`, font: { size: panelFontSize } },
          xaxis: { title: `${reduction}_1`, showgrid: false, zeroline: false, constrain: 'domain', titlefont: { size: panelFontSize - 2 }, range: axisRange?.x },
          yaxis: { title: `${reduction}_2`, showgrid: false, zeroline: false, scaleanchor: 'x', scaleratio: 1, titlefont: { size: panelFontSize - 2 }, range: axisRange?.y },
          legend: { itemsizing: 'constant' },
          annotations: clusterAnnotations,
          margin: { t: 40, l: 55, r: 20, b: 55 },
          paper_bgcolor: 'transparent', plot_bgcolor: 'transparent',
        }} config={{ responsive: false }}
          onInitialized={(_: any, gd: any) => { plotRefs.current[panelKey] = gd }}
          onUpdate={(_: any, gd: any) => { plotRefs.current[panelKey] = gd }} />
      </div>
    )
  }

  async function handleDownloadPdf() {
    setPdfExporting(true)
    try {
      await downloadPlotGridPdf(panelKeys, gridCols, panelW, panelH, plotRefs, 'UMAP')
    } catch (e) {
      toast.error('Download failed: ' + String(e))
    } finally {
      setPdfExporting(false)
    }
  }

  return (
    <div className="p-4 space-y-3">
      <div className="flex items-center gap-3">
        <button onClick={handleDownloadPdf} disabled={pdfExporting}
          className="px-3 py-2 text-sm border border-slate-300 rounded-lg hover:bg-slate-50 text-slate-600 disabled:opacity-50">
          {pdfExporting ? 'Exporting…' : '↓ Download PDF (vector)'}
        </button>
        <RFigureButton build={() => {
          const idx = red.cells.map((_: string, i: number) => i).filter((i: number) => mask[i])
          return buildEmbeddingSpec({
            reduction,
            x: idx.map((i: number) => red.x[i]), y: idx.map((i: number) => red.y[i]),
            group: idx.map((i: number) => String(colorVals[i])),
            split: splitBy ? idx.map((i: number) => String(splitMeta[i])) : null,
            colors: colorMap, legendTitle: colorBy, title: `${reduction} — ${colorBy}`,
            filename: `UMAP_${reduction}_${colorBy}${splitBy ? `_split_${splitBy}` : ''}`,
          })
        }} />
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: `repeat(${gridCols}, ${panelW}px)`, gap: 12 }}>
        {splitGroups.map(makePlot)}
      </div>
    </div>
  )
}
// Memoized so unrelated ExplorePage re-renders (sidebar tweaks, cache polling, other
// tabs' state) don't cascade into this tab while it's mounted but inactive.
const UMAPTabMemo = memo(UMAPTab)

// ── Shared vector-PDF export for panel-grid plots (Feature/Violin/Box plots) ────
// Tiles every gene's panel onto a single PDF page at its on-screen grid position,
// embedding the Plotly SVG paths directly (via svg2pdf.js) rather than rasterizing —
// matching what ggsave() would produce for a multi-panel ggplot, so the file opens
// fully editable in Illustrator instead of as a flattened screenshot.
async function downloadPlotGridPdf(
  genes: string[], gridCols: number, panelW: number, panelH: number,
  plotRefs: { current: Record<string, any> }, filenamePrefix: string,
  filenameParts: string[] = genes,
): Promise<void> {
  if (genes.length === 0) return
  const PlotlyLib = (window as any).Plotly
  if (!PlotlyLib) { toast.error('Plotly not ready — try again in a moment'); return }
  const { jsPDF } = await import('jspdf')
  const { svg2pdf } = await import('svg2pdf.js')
  const PX_TO_MM = 0.2646
  const rows  = Math.ceil(genes.length / gridCols)
  const pageW = gridCols * panelW * PX_TO_MM
  const pageH = rows * panelH * PX_TO_MM
  const doc = new jsPDF({ orientation: pageW > pageH ? 'landscape' : 'portrait', unit: 'mm', format: [pageW, pageH] })

  for (let i = 0; i < genes.length; i++) {
    const gd = plotRefs.current[genes[i]]
    if (!gd) continue
    const svgStr: string = await PlotlyLib.toImage(gd, { format: 'svg' })
    // Plotly renders negative tick labels with the Unicode minus sign (U+2212), which
    // jsPDF's built-in fonts (WinAnsi-encoded) can't represent — it falls back to an
    // unrelated glyph (shows up as a stray "). Normalize to a plain ASCII hyphen first.
    const svgText = decodeURIComponent(svgStr.replace(/^data:image\/svg\+xml,/, '')).replace(/−/g, '-')
    const svgEl = new DOMParser().parseFromString(svgText, 'image/svg+xml').querySelector('svg')!
    const col = i % gridCols
    const row = Math.floor(i / gridCols)
    await svg2pdf(svgEl, doc, {
      x: col * panelW * PX_TO_MM, y: row * panelH * PX_TO_MM,
      width: panelW * PX_TO_MM, height: panelH * PX_TO_MM,
    })
  }

  doc.save(`${filenamePrefix}_${filenameParts.join('_').replace(/[^a-zA-Z0-9_-]/g, '_')}.pdf`)
}

// ── Feature plot ───────────────────────────────────────────────────────────────
const MAX_FP_POINTS = 3000

const FP_PANEL_SIZES: Record<number, { w: number; h: number; dot: number; fontSize: number }> = {
  1: { w: 700, h: 660, dot: 6, fontSize: 14 },
  2: { w: 520, h: 490, dot: 5, fontSize: 13 },
  3: { w: 380, h: 360, dot: 4, fontSize: 12 },
  4: { w: 300, h: 280, dot: 3, fontSize: 11 },
}

function FeaturePlotTab({ meta, reduction, assay, slot, selectedClusters, colorBy, splitBy, sessionId }: any) {
  const [geneInput,      setGeneInput]      = useState('')
  const [exprData,       setExprData]       = useState<Record<string, number[]> | null>(null)
  const [cells,          setCells]          = useState<string[]>([])
  const [loading,        setLoading]        = useState(false)
  const [requestedGenes, setRequestedGenes] = useState<string[]>([])
  const [fetchError,     setFetchError]     = useState<string | null>(null)
  const plotRefs = useRef<Record<string, any>>({})

  const red = meta.reductions[reduction]
  const validGenes = exprData ? Object.keys(exprData) : []

  // Split-by (when enabled in the sidebar): one row per gene, one column per split
  // group — the layout of Seurat's FeaturePlot(split.by = ...).
  const metaIndex = useMemo(
    () => Object.fromEntries(meta.cells.map((c: string, i: number) => [c, i])),
    [meta.cells]
  )
  const splitMeta = useMemo<string[]>(() => {
    if (!splitBy || !red) return []
    const vals = meta.metadata[splitBy] ?? []
    return red.cells.map((c: string) => String(vals[metaIndex[c]] ?? ''))
  }, [splitBy, red, meta, metaIndex])
  const splitGroups = useMemo<string[]>(() => [...new Set(splitMeta)], [splitMeta])
  const isSplit = splitGroups.length > 0
  const panelKeys = isSplit ? validGenes.flatMap(g => splitGroups.map(s => `${g}__${s}`)) : validGenes

  const gridCols = isSplit
    ? splitGroups.length
    : validGenes.length === 0 ? 1 : validGenes.length === 1 ? 1 : validGenes.length <= 4 ? 2 : validGenes.length <= 9 ? 3 : 4
  const sizeTier = isSplit ? Math.min(4, gridCols) : gridCols
  const { w: panelW, h: panelH, dot: panelDot, fontSize: panelFontSize } = FP_PANEL_SIZES[sizeTier]

  async function fetchExpr() {
    const genes = geneInput.split(',').map((g: string) => g.trim()).filter(Boolean)
    if (!genes.length) { toast.error('Enter at least one gene'); return }
    setLoading(true)
    setFetchError(null)
    setRequestedGenes(genes)
    try {
      const res = await getGeneExpression(sessionId, genes.join(','), assay, slot)
      setExprData(res.expression)
      setCells(res.cells)
      const found = Object.keys(res.expression)
      const missing = genes.filter(g => !found.includes(g))
      if (found.length === 0) toast.error('No genes found — check spelling and case (e.g. Cd3e not cd3e)')
      else if (missing.length) toast(`${missing.join(', ')} not found in dataset`, { icon: '⚠️' })
    } catch (e: any) {
      const msg = e.response?.data?.detail || 'Failed to fetch expression'
      setFetchError(msg)
      setExprData(null)
      toast.error('Expression fetch failed')
    }
    finally { setLoading(false) }
  }

  function clearResults() { setExprData(null); setCells([]); setGeneInput(''); setRequestedGenes([]); setFetchError(null) }

  // Memoize all heavy plot computation — only reruns when data/settings change, not on keystroke
  const plotSection = useMemo(() => {
    if (!exprData || !red) return null
    if (validGenes.length === 0) return null

    const cols = gridCols
    const w = panelW, h = panelH, dot = panelDot, fontSize = panelFontSize

    const idxMap        = Object.fromEntries(cells.map((c: string, i: number) => [c, i]))
    const colorVals     = meta.metadata[colorBy] ?? []
    const clusterGroups = [...new Set(colorVals)] as string[]
    const fullIndices   = red.cells.map((_: string, i: number) => i)

    // Evenly spaced subsample (preserves spatial coverage) — per split group, so
    // every panel gets up to MAX_FP_POINTS points rather than sharing one budget.
    const subsample = (idx: number[]) => {
      const step = idx.length > MAX_FP_POINTS ? idx.length / MAX_FP_POINTS : 1
      return Array.from({ length: Math.min(idx.length, MAX_FP_POINTS) }, (_, i) => idx[Math.floor(i * step)])
    }

    // Centroid label — one boxed annotation per cluster (full cell list for accuracy).
    // A plain text trace reads poorly against similarly-coloured points, so give each
    // label a white pill background instead.
    const makeAnnotations = (panelIdx: number[]) => clusterGroups.map(g => {
      const idx = panelIdx.filter((i: number) => colorVals[metaIndex[red.cells[i]]] === g)
      if (!idx.length) return null
      return {
        x: idx.reduce((s: number, i: number) => s + red.x[i], 0) / idx.length,
        y: idx.reduce((s: number, i: number) => s + red.y[i], 0) / idx.length,
        text: `<b>${String(g)}</b>`,
        showarrow: false,
        font: { size: Math.max(9, fontSize - 2), color: '#1e293b', family: 'Arial Black, Arial, sans-serif' },
        bgcolor: 'rgba(255,255,255,0.85)',
        bordercolor: '#94a3b8',
        borderwidth: 1,
        borderpad: 2,
      }
    }).filter(Boolean)

    // One entry per panel column: all cells when unsplit, else each split group's cells
    const panels = (isSplit
      ? splitGroups.map(grp => ({ grp: grp as string | null, idx: fullIndices.filter((i: number) => splitMeta[i] === grp) }))
      : [{ grp: null as string | null, idx: fullIndices }]
    ).map(p => ({ ...p, sub: subsample(p.idx), annotations: makeAnnotations(p.idx) }))

    // Fix every split panel's axes to the full extent so the same coordinates line
    // up across panels (same reasoning as UMAPTab). Padded by 5% like Plotly's autorange.
    let axisRange: { x: number[]; y: number[] } | null = null
    if (isSplit && red.x.length) {
      let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity
      for (let i = 0; i < red.x.length; i++) {
        xMin = Math.min(xMin, red.x[i]); xMax = Math.max(xMax, red.x[i])
        yMin = Math.min(yMin, red.y[i]); yMax = Math.max(yMax, red.y[i])
      }
      const xPad = (xMax - xMin) * 0.05 || 1
      const yPad = (yMax - yMin) * 0.05 || 1
      axisRange = { x: [xMin - xPad, xMax + xPad], y: [yMin - yPad, yMax + yPad] }
    }

    return (
      <div style={{ display: 'grid', gridTemplateColumns: `repeat(${cols}, ${w}px)`, gap: 12 }}>
        {validGenes.flatMap(gene => {
          const exprVals = exprData[gene]
          const allColor = red.cells.map((c: string) => exprVals[idxMap[c]] ?? 0)
          // Colour scale shared across a gene's split panels so they're directly comparable
          let cmin = Infinity, cmax = -Infinity
          for (const v of allColor) { cmin = Math.min(cmin, v); cmax = Math.max(cmax, v) }

          return panels.map(({ grp, sub, annotations }) => {
            const refKey = grp === null ? gene : `${gene}__${grp}`
            // Sort ascending by expression so high-expression points render on top
            const order = [...sub].sort((a, b) => allColor[a] - allColor[b])

            const markerTrace = {
              type: 'scatter' as const,
              mode: 'markers' as const,
              x: order.map(i => red.x[i]), y: order.map(i => red.y[i]),
              marker: {
                color: order.map(i => allColor[i]),
                colorscale: [[0, '#d3d3d3'], [0.05, '#c6dbef'], [0.2, '#6baed6'], [0.5, '#2171b5'], [1, '#08306b']],
                cmin, cmax,
                size: dot, opacity: 0.85,
                showscale: true,
                colorbar: { thickness: 10, len: 0.55, x: 1.02 },
              },
              hoverinfo: 'skip' as const,
              name: gene,
            }

            return (
              <Plot key={`fp-${refKey}-${reduction}`} data={[markerTrace]} layout={{
                width: w, height: h,
                title: { text: grp === null ? gene : `${gene} — ${grp}`, font: { size: fontSize } },
                xaxis: { title: `${reduction}_1`, showgrid: false, zeroline: false, constrain: 'domain', titlefont: { size: fontSize - 2 }, range: axisRange?.x },
                yaxis: { title: `${reduction}_2`, showgrid: false, zeroline: false, scaleanchor: 'x', scaleratio: 1, titlefont: { size: fontSize - 2 }, range: axisRange?.y },
                annotations,
                margin: { t: 40, l: 50, r: 55, b: 45 },
                paper_bgcolor: 'transparent', plot_bgcolor: 'transparent',
              }} config={{ responsive: false }}
                onInitialized={(_: any, gd: any) => { plotRefs.current[refKey] = gd }}
                onUpdate={(_: any, gd: any) => { plotRefs.current[refKey] = gd }} />
            )
          })
        })}
      </div>
    )
  }, [exprData, cells, red, meta, metaIndex, colorBy, reduction, validGenes, isSplit, splitGroups, splitMeta, gridCols, panelW, panelH, panelDot, panelFontSize])

  const [pdfExporting, setPdfExporting] = useState(false)
  async function handleDownloadPdf() {
    setPdfExporting(true)
    try {
      await downloadPlotGridPdf(panelKeys, gridCols, panelW, panelH, plotRefs, 'FeaturePlot',
        isSplit ? [...validGenes, 'split', splitBy] : validGenes)
    } catch (e) {
      toast.error('Download failed: ' + String(e))
    } finally {
      setPdfExporting(false)
    }
  }

  return (
    <div className="p-4 space-y-4">
      <div className="flex items-center gap-3">
        <input value={geneInput} onChange={e => setGeneInput(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && fetchExpr()}
          placeholder="Gene(s) — comma separated, e.g. Cd3e, Cd8a"
          className="border border-slate-300 rounded-lg px-3 py-2 text-sm w-96 focus:outline-none focus:ring-2 focus:ring-indigo-400" />
        <button onClick={fetchExpr} disabled={loading}
          className="bg-indigo-600 hover:bg-indigo-700 text-white px-4 py-2 rounded-lg text-sm disabled:opacity-50">
          {loading ? 'Loading…' : 'Plot'}
        </button>
        {exprData && (
          <button onClick={clearResults}
            className="text-sm text-slate-400 hover:text-red-500 border border-slate-200 hover:border-red-300 px-3 py-2 rounded-lg transition-colors">
            Clear
          </button>
        )}
        {validGenes.length > 0 && (
          <button onClick={handleDownloadPdf} disabled={pdfExporting}
            className="px-3 py-2 text-sm border border-slate-300 rounded-lg hover:bg-slate-50 text-slate-600 disabled:opacity-50">
            {pdfExporting ? 'Exporting…' : '↓ Download PDF (vector)'}
          </button>
        )}
        {validGenes.length > 0 && (
          <RFigureButton build={() => {
            if (!exprData || !red) return null
            const idxMap = Object.fromEntries(cells.map((c: string, i: number) => [c, i]))
            const colorVals = meta.metadata[colorBy] ?? []
            return buildFeatureSpec({
              reduction, x: red.x, y: red.y,
              features: Object.fromEntries(validGenes.map(g =>
                [g, red.cells.map((c: string) => exprData[g][idxMap[c]] ?? 0)])),
              split: isSplit ? splitMeta : null,
              labelGroup: red.cells.map((c: string) => String(colorVals[metaIndex[c]] ?? '')),
              filename: `FeaturePlot_${validGenes.join('_')}${isSplit ? `_split_${splitBy}` : ''}`,
            })
          }} />
        )}
        <CacheBuildButton sessionId={sessionId} assay={assay} slot={slot} />
      </div>

      {exprData && Object.keys(exprData).length === 0 && (
        <p className="text-amber-600 text-sm">No matching genes found for: <strong>{requestedGenes.join(', ')}</strong>. Gene names are case-sensitive.</p>
      )}

      {fetchError && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700 font-mono whitespace-pre-wrap">
          <span className="font-semibold not-italic">Error: </span>{fetchError}
        </div>
      )}

      {plotSection}
    </div>
  )
}
const FeaturePlotTabMemo = memo(FeaturePlotTab)

// ── Violin plot ────────────────────────────────────────────────────────────────
const DIST_PANEL_SIZES: Record<number, { w: number; h: number; fontSize: number }> = {
  1: { w: 900, h: 420, fontSize: 13 },
  2: { w: 540, h: 380, fontSize: 12 },
  3: { w: 370, h: 340, fontSize: 11 },
  4: { w: 280, h: 300, fontSize: 10 },
}

// Shared by the Violin Plot and Box Plot tabs — identical in every way except the
// Plotly trace type and a couple of trace-only options, so both tabs are just this
// component mounted with a different `plotType`.
function DistributionPlotTab({ meta, assay, slot, selectedClusters, colorBy, splitBy, sessionId, plotType }: any) {
  const [geneInput,      setGeneInput]      = useState('')
  const [exprData,       setExprData]       = useState<Record<string, number[]> | null>(null)
  const [cells,          setCells]          = useState<string[]>([])
  const [loading,        setLoading]        = useState(false)
  const [requestedGenes, setRequestedGenes] = useState<string[]>([])
  const [fetchError,     setFetchError]     = useState<string | null>(null)
  const plotRefs = useRef<Record<string, any>>({})

  const colorVals = meta.metadata[colorBy] ?? []
  const colorMap  = catColorMap(colorVals)
  const groups    = ([...new Set(colorVals)] as string[]).sort()
  // Split-by (when enabled in the sidebar): within each cluster, one violin/box per
  // split group, coloured by split group — like Seurat's VlnPlot(split.by = ...).
  const splitVals   = useMemo<string[]>(
    () => splitBy ? (meta.metadata[splitBy] ?? []).map((v: any) => String(v ?? '')) : [],
    [meta, splitBy]
  )
  const splitGroups = useMemo(() => [...new Set(splitVals)], [splitVals])
  const splitColors = useMemo(() => catColorMap(splitGroups), [splitGroups])
  const validGenes = exprData ? Object.keys(exprData) : []
  const gridCols   = validGenes.length === 0 ? 1 : validGenes.length === 1 ? 1 : validGenes.length <= 4 ? 2 : validGenes.length <= 9 ? 3 : 4
  const { w: panelW, h: panelH, fontSize: panelFontSize } = DIST_PANEL_SIZES[gridCols]
  const filenamePrefix = plotType === 'box' ? 'BoxPlot' : 'ViolinPlot'

  async function fetchExpr() {
    const genes = geneInput.split(',').map((g: string) => g.trim()).filter(Boolean)
    if (!genes.length) { toast.error('Enter at least one gene'); return }
    setLoading(true)
    setFetchError(null)
    setRequestedGenes(genes)
    try {
      const res = await getGeneExpression(sessionId, genes.join(','), assay, slot)
      setExprData(res.expression)
      setCells(res.cells)
      const found = Object.keys(res.expression)
      const missing = genes.filter(g => !found.includes(g))
      if (found.length === 0) toast.error('No genes found — check spelling and case (e.g. Cd3e not cd3e)')
      else if (missing.length) toast(`${missing.join(', ')} not found in dataset`, { icon: '⚠️' })
    } catch (e: any) {
      const msg = e.response?.data?.detail || 'Failed to fetch expression'
      setFetchError(msg)
      setExprData(null)
      toast.error('Expression fetch failed')
    }
    finally { setLoading(false) }
  }

  function clearResults() { setExprData(null); setCells([]); setGeneInput(''); setRequestedGenes([]); setFetchError(null) }

  const [pdfExporting, setPdfExporting] = useState(false)
  async function handleDownloadPdf() {
    setPdfExporting(true)
    try {
      await downloadPlotGridPdf(validGenes, gridCols, panelW, panelH, plotRefs, filenamePrefix)
    } catch (e) {
      toast.error('Download failed: ' + String(e))
    } finally {
      setPdfExporting(false)
    }
  }

  const plotSection = useMemo(() => {
    if (!exprData) return null
    if (validGenes.length === 0) return null

    const cols = gridCols
    const w = panelW, h = panelH, fontSize = panelFontSize
    const idxMap = Object.fromEntries(cells.map((c, i) => [c, i]))
    const groupSet = new Set(groups)

    return (
      <div style={{ display: 'grid', gridTemplateColumns: `repeat(${cols}, ${w}px)`, gap: 12 }}>
        {validGenes.map(gene => {
          const traces = splitBy ? splitGroups.map(sg => {
            // x carries each cell's cluster so Plotly groups this split's bodies side by
            // side with the other splits' within every cluster slot (violinmode/boxmode 'group')
            const cellIdx = meta.cells.map((_: string, i: number) => i)
              .filter((i: number) => splitVals[i] === sg && groupSet.has(colorVals[i]))
            const x = cellIdx.map((i: number) => String(colorVals[i]))
            const y = cellIdx.map((i: number) => exprData[gene][idxMap[meta.cells[i]]] ?? 0)
            return plotType === 'box'
              ? { type: 'box' as const, name: sg, legendgroup: sg, x, y, boxmean: true, boxpoints: 'outliers' as const, marker: { color: splitColors[sg] } }
              : { type: 'violin' as const, name: sg, legendgroup: sg, scalegroup: sg, x, y, box: { visible: true }, meanline: { visible: true }, marker: { color: splitColors[sg] }, line: { color: splitColors[sg] }, points: false as const }
          }) : groups.map(grp => {
            const y = meta.cells
              .filter((_: string, i: number) => colorVals[i] === grp)
              .map((c: string) => exprData[gene][idxMap[c]] ?? 0)
            // x0 gives each cluster its own category slot on the x-axis — without it, every
            // trace defaults to the same position (x0 = 0) and all bodies get squeezed into
            // one slot, rendering as near-invisible slivers instead of properly sized shapes.
            return plotType === 'box'
              ? { type: 'box' as const, name: String(grp), x0: String(grp), y, width: 0.7, boxmean: true, boxpoints: 'outliers' as const, marker: { color: colorMap[grp as string] } }
              : { type: 'violin' as const, name: String(grp), x0: String(grp), y, width: 0.85, box: { visible: true }, meanline: { visible: true }, marker: { color: colorMap[grp as string] }, points: false }
          })
          return (
            <Plot key={`dist-${gene}`} data={traces} layout={{
              width: w, height: h,
              title: { text: gene, font: { size: fontSize } },
              xaxis: { title: colorBy, type: 'category', tickangle: -45, tickfont: { size: fontSize - 2 },
                categoryorder: 'array', categoryarray: groups },
              yaxis: { title: 'Expression', zeroline: false, titlefont: { size: fontSize - 1 } },
              violinmode: 'group',
              violingap: 0.15,
              boxmode: 'group',
              boxgap: 0.15,
              showlegend: !!splitBy,
              legend: { title: { text: splitBy }, font: { size: fontSize - 2 } },
              margin: { t: 40, l: 55, r: 15, b: 90 },
              paper_bgcolor: 'transparent', plot_bgcolor: 'transparent',
            }} config={{ responsive: false }}
              onInitialized={(_: any, gd: any) => { plotRefs.current[gene] = gd }}
              onUpdate={(_: any, gd: any) => { plotRefs.current[gene] = gd }} />
          )
        })}
      </div>
    )
  }, [exprData, cells, meta, colorBy, colorVals, groups, colorMap, splitBy, splitVals, splitGroups, splitColors, plotType, validGenes, gridCols, panelW, panelH, panelFontSize])

  return (
    <div className="p-4 space-y-4">
      <div className="flex items-center gap-3">
        <input value={geneInput} onChange={e => setGeneInput(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && fetchExpr()}
          placeholder="Gene(s) — comma separated, e.g. Cd3e, Cd8a"
          className="border border-slate-300 rounded-lg px-3 py-2 text-sm w-96 focus:outline-none focus:ring-2 focus:ring-indigo-400" />
        <button onClick={fetchExpr} disabled={loading}
          className="bg-indigo-600 hover:bg-indigo-700 text-white px-4 py-2 rounded-lg text-sm disabled:opacity-50">
          {loading ? 'Loading…' : 'Plot'}
        </button>
        {exprData && (
          <button onClick={clearResults}
            className="text-sm text-slate-400 hover:text-red-500 border border-slate-200 hover:border-red-300 px-3 py-2 rounded-lg transition-colors">
            Clear
          </button>
        )}
        {validGenes.length > 0 && (
          <button onClick={handleDownloadPdf} disabled={pdfExporting}
            className="px-3 py-2 text-sm border border-slate-300 rounded-lg hover:bg-slate-50 text-slate-600 disabled:opacity-50">
            {pdfExporting ? 'Exporting…' : '↓ Download PDF (vector)'}
          </button>
        )}
        {validGenes.length > 0 && (
          <RFigureButton build={() => {
            if (!exprData) return null
            const idxMap = Object.fromEntries(cells.map((c: string, i: number) => [c, i]))
            return buildDistributionSpec({
              kind: plotType === 'box' ? 'box' : 'violin',
              group: meta.cells.map((_: string, i: number) => String(colorVals[i] ?? '')), groupLevels: groups,
              features: Object.fromEntries(validGenes.map(g =>
                [g, meta.cells.map((c: string) => exprData[g][idxMap[c]] ?? 0)])),
              split: splitBy ? splitVals : null, splitTitle: splitBy || '',
              colors: colorMap, splitColors: splitColors,
              xLabel: colorBy, yLabel: 'Expression',
              filename: `${filenamePrefix}_${validGenes.join('_')}${splitBy ? `_split_${splitBy}` : ''}`,
            })
          }} />
        )}
        <CacheBuildButton sessionId={sessionId} assay={assay} slot={slot} />
      </div>

      {exprData && Object.keys(exprData).length === 0 && (
        <p className="text-amber-600 text-sm">No matching genes found for: <strong>{requestedGenes.join(', ')}</strong>. Gene names are case-sensitive.</p>
      )}

      {fetchError && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700 font-mono whitespace-pre-wrap">
          <span className="font-semibold not-italic">Error: </span>{fetchError}
        </div>
      )}

      {plotSection}
    </div>
  )
}
const DistributionPlotTabMemo = memo(DistributionPlotTab)

// ── Gene module score ────────────────────────────────────────────────────────
// Upload a gene-list file (one column per module) → AddModuleScore runs server-side
// and returns per-cell scores shaped exactly like getGeneExpression's per-gene
// output, so the heatmap/feature-plot/violin-plot views below reuse the same
// UMAP-coordinate and colour-by-metadata plumbing as the Feature Plot / Violin
// Plot tabs — just fed from uploaded module scores instead of fetched gene expression.
function ModuleScoreTab({ meta, reduction, assay, colorBy, sessionId }: any) {
  const [file,           setFile]           = useState<File | null>(null)
  const [ctrl,           setCtrl]           = useState(50)
  const [taskId,         setTaskId]         = useState<string | null>(null)
  const [status,         setStatus]         = useState<'idle' | 'running' | 'done' | 'error' | 'cancelled'>('idle')
  const [errorMsg,       setErrorMsg]       = useState<string | null>(null)
  const [log,            setLog]            = useState('')
  const [exprData,       setExprData]       = useState<Record<string, number[]> | null>(null)
  const [cells,          setCells]          = useState<string[]>([])
  const [modules,        setModules]        = useState<string[]>([])
  const [selectedModules, setSelectedModules] = useState<string[]>([])
  const [subTab,         setSubTab]         = useState<'heatmap' | 'feature' | 'violin'>('heatmap')
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const featureRefs = useRef<Record<string, any>>({})
  const violinRefs   = useRef<Record<string, any>>({})
  const heatmapRefs  = useRef<Record<string, any>>({})

  useEffect(() => () => { if (pollRef.current) clearInterval(pollRef.current) }, [])

  async function handleRun() {
    if (!file) { toast.error('Choose a gene-list file (.csv, .xls, .xlsx)'); return }
    setStatus('running'); setErrorMsg(null); setLog('')
    try {
      const res = await startModuleScore({ session_id: sessionId, assay, ctrl, file })
      setTaskId(res.task_id)
      pollRef.current = setInterval(async () => {
        try {
          const s = await getModuleScoreStatus(res.task_id)
          setLog(s.log ?? '')
          if (s.status === 'running') return
          clearInterval(pollRef.current!); pollRef.current = null
          if (s.status === 'done') {
            setExprData(s.expression); setCells(s.cells)
            const mods = Object.keys(s.expression)
            setModules(mods); setSelectedModules(mods)
            setStatus('done')
          } else if (s.status === 'error') {
            setErrorMsg(s.error); setStatus('error')
          } else {
            setStatus('cancelled')
          }
        } catch {
          clearInterval(pollRef.current!); pollRef.current = null
          setErrorMsg('Lost connection while polling status'); setStatus('error')
        }
      }, 3000)
    } catch (e: any) {
      setStatus('error')
      setErrorMsg(e.response?.data?.detail || 'Failed to start module score computation')
    }
  }

  async function handleCancel() {
    if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null }
    if (taskId) { try { await cancelModuleScore(taskId) } catch { /* best effort */ } }
    setStatus('cancelled')
  }

  function clearResults() {
    setExprData(null); setCells([]); setModules([]); setSelectedModules([])
    setStatus('idle'); setErrorMsg(null); setTaskId(null); setLog(''); setFile(null)
  }

  // ── Heatmap: mean module score per cluster, row (module) z-scored ──────────
  const heatmapData = useMemo(() => {
    if (!exprData || modules.length === 0) return null
    const idxMap    = Object.fromEntries(cells.map((c, i) => [c, i]))
    const colorVals = meta.metadata[colorBy] ?? []
    const metaIndex = Object.fromEntries(meta.cells.map((c: string, i: number) => [c, i]))
    const clusters  = ([...new Set(cells.map(c => colorVals[metaIndex[c]]))] as string[]).sort()

    const matrix = modules.map(mod => {
      const means = clusters.map(cl => {
        const vals = cells.filter(c => colorVals[metaIndex[c]] === cl).map(c => exprData[mod][idxMap[c]])
        return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0
      })
      const mean = means.reduce((a, b) => a + b, 0) / means.length
      const variance = means.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(means.length - 1, 1)
      const sd = Math.sqrt(variance) || 1
      return means.map(m => (m - mean) / sd)
    })
    return { clusters, matrix }
  }, [exprData, modules, cells, meta, colorBy])

  async function handleDownloadHeatmapPdf() {
    try { await downloadPlotGridPdf(['heatmap'], 1, 900, Math.max(320, modules.length * 32 + 140), heatmapRefs, 'ModuleScore_Heatmap') }
    catch (e) { toast.error('Download failed: ' + String(e)) }
  }
  async function handleDownloadFeaturePdf() {
    try { await downloadPlotGridPdf(selectedModules, fpGridCols, FP_PANEL_SIZES[fpGridCols].w, FP_PANEL_SIZES[fpGridCols].h, featureRefs, 'ModuleScore_FeaturePlot') }
    catch (e) { toast.error('Download failed: ' + String(e)) }
  }
  async function handleDownloadViolinPdf() {
    try { await downloadPlotGridPdf(selectedModules, vGridCols, DIST_PANEL_SIZES[vGridCols].w, DIST_PANEL_SIZES[vGridCols].h, violinRefs, 'ModuleScore_ViolinPlot') }
    catch (e) { toast.error('Download failed: ' + String(e)) }
  }

  const red = meta.reductions[reduction]
  const fpGridCols = selectedModules.length <= 1 ? 1 : selectedModules.length <= 4 ? 2 : selectedModules.length <= 9 ? 3 : 4
  const vGridCols  = fpGridCols

  const featureSection = useMemo(() => {
    if (!exprData || !red || selectedModules.length === 0) return null
    const { w, h, dot, fontSize } = FP_PANEL_SIZES[fpGridCols]
    const idxMap    = Object.fromEntries(cells.map((c, i) => [c, i]))
    const colorVals = meta.metadata[colorBy] ?? []
    const metaIndex = Object.fromEntries(meta.cells.map((c: string, i: number) => [c, i]))
    const clusterGroups = [...new Set(colorVals)] as string[]
    const fullIndices = red.cells.map((_: string, i: number) => i)
    const clusterAnnotations = clusterGroups.map(g => {
      const idx = fullIndices.filter((i: number) => colorVals[metaIndex[red.cells[i]]] === g)
      if (!idx.length) return null
      return {
        x: idx.reduce((s: number, i: number) => s + red.x[i], 0) / idx.length,
        y: idx.reduce((s: number, i: number) => s + red.y[i], 0) / idx.length,
        text: `<b>${String(g)}</b>`, showarrow: false,
        font: { size: Math.max(9, fontSize - 2), color: '#1e293b', family: 'Arial Black, Arial, sans-serif' },
        bgcolor: 'rgba(255,255,255,0.85)', bordercolor: '#94a3b8', borderwidth: 1, borderpad: 2,
      }
    }).filter(Boolean)

    // Subsample indices for rendering — evenly spaced to preserve spatial coverage
    const n_cells = red.cells.length
    const step    = n_cells > MAX_FP_POINTS ? n_cells / MAX_FP_POINTS : 1
    const subIdx  = Array.from({ length: Math.min(n_cells, MAX_FP_POINTS) }, (_, i) => Math.floor(i * step))
    const subX    = subIdx.map((i: number) => red.x[i])
    const subY    = subIdx.map((i: number) => red.y[i])

    return (
      <div style={{ display: 'grid', gridTemplateColumns: `repeat(${fpGridCols}, ${w}px)`, gap: 12 }}>
        {selectedModules.map(mod => {
          const allColor = red.cells.map((c: string) => exprData[mod][idxMap[c]] ?? 0)
          const subColor = subIdx.map((i: number) => allColor[i])
          const cmin = Math.min(...allColor)
          const cmax = Math.max(...allColor)
          const order = Array.from({ length: subColor.length }, (_, i) => i).sort((a, b) => subColor[a] - subColor[b])
          const sortedX = order.map(i => subX[i])
          const sortedY = order.map(i => subY[i])
          const sortedColor = order.map(i => subColor[i])
          const markerTrace = {
            type: 'scatter' as const, mode: 'markers' as const,
            x: sortedX, y: sortedY,
            marker: {
              color: sortedColor,
              colorscale: [[0, '#d3d3d3'], [0.05, '#c6dbef'], [0.2, '#6baed6'], [0.5, '#2171b5'], [1, '#08306b']],
              cmin, cmax, size: dot, opacity: 0.85, showscale: true, colorbar: { thickness: 10, len: 0.55, x: 1.02 },
            },
            hoverinfo: 'skip' as const, name: mod,
          }
          return (
            <Plot key={`ms-fp-${mod}`} data={[markerTrace]} layout={{
              width: w, height: h,
              title: { text: mod, font: { size: fontSize } },
              xaxis: { title: `${reduction}_1`, showgrid: false, zeroline: false, constrain: 'domain', titlefont: { size: fontSize - 2 } },
              yaxis: { title: `${reduction}_2`, showgrid: false, zeroline: false, scaleanchor: 'x', scaleratio: 1, titlefont: { size: fontSize - 2 } },
              annotations: clusterAnnotations,
              margin: { t: 40, l: 50, r: 55, b: 45 },
              paper_bgcolor: 'transparent', plot_bgcolor: 'transparent',
            }} config={{ responsive: false }}
              onInitialized={(_: any, gd: any) => { featureRefs.current[mod] = gd }}
              onUpdate={(_: any, gd: any) => { featureRefs.current[mod] = gd }} />
          )
        })}
      </div>
    )
  }, [exprData, cells, red, meta, colorBy, reduction, selectedModules, fpGridCols])

  const violinSection = useMemo(() => {
    if (!exprData || selectedModules.length === 0) return null
    const { w, h, fontSize } = DIST_PANEL_SIZES[vGridCols]
    const idxMap    = Object.fromEntries(cells.map((c, i) => [c, i]))
    const colorVals = meta.metadata[colorBy] ?? []
    const colorMap  = catColorMap(colorVals)
    const groups    = ([...new Set(colorVals)] as string[]).sort()

    return (
      <div style={{ display: 'grid', gridTemplateColumns: `repeat(${vGridCols}, ${w}px)`, gap: 12 }}>
        {selectedModules.map(mod => {
          const traces = groups.map(grp => {
            const y = meta.cells
              .filter((_: string, i: number) => colorVals[i] === grp)
              .map((c: string) => exprData[mod][idxMap[c]] ?? 0)
            return { type: 'violin' as const, name: String(grp), x0: String(grp), y, width: 0.85,
              box: { visible: true }, meanline: { visible: true }, marker: { color: colorMap[grp as string] }, points: false }
          })
          return (
            <Plot key={`ms-vln-${mod}`} data={traces} layout={{
              width: w, height: h,
              title: { text: mod, font: { size: fontSize } },
              xaxis: { title: colorBy, type: 'category', tickangle: -45, tickfont: { size: fontSize - 2 } },
              yaxis: { title: 'Module score', zeroline: false, titlefont: { size: fontSize - 1 } },
              violinmode: 'group', violingap: 0.15, showlegend: false,
              margin: { t: 40, l: 55, r: 15, b: 90 },
              paper_bgcolor: 'transparent', plot_bgcolor: 'transparent',
            }} config={{ responsive: false }}
              onInitialized={(_: any, gd: any) => { violinRefs.current[mod] = gd }}
              onUpdate={(_: any, gd: any) => { violinRefs.current[mod] = gd }} />
          )
        })}
      </div>
    )
  }, [exprData, cells, meta, colorBy, selectedModules, vGridCols])

  return (
    <div className="p-4 space-y-4">
      <div className="flex items-center gap-3 flex-wrap">
        <input type="file" accept=".csv,.xls,.xlsx"
          onChange={e => setFile(e.target.files?.[0] ?? null)}
          className="text-sm border border-slate-300 rounded-lg px-3 py-1.5 file:mr-3 file:py-1 file:px-2 file:rounded file:border-0 file:bg-indigo-50 file:text-indigo-600 file:text-sm" />
        <label className="text-xs text-slate-500 flex items-center gap-1.5">
          Ctrl genes
          <input type="number" min={1} value={ctrl} onChange={e => setCtrl(Number(e.target.value))}
            className="w-16 border border-slate-300 rounded px-2 py-1 text-sm" />
        </label>
        <button onClick={handleRun} disabled={status === 'running'}
          className="bg-indigo-600 hover:bg-indigo-700 text-white px-4 py-2 rounded-lg text-sm disabled:opacity-50">
          {status === 'running' ? 'Running…' : 'Compute module scores'}
        </button>
        {status === 'running' && (
          <button onClick={handleCancel} className="text-sm text-red-500 border border-red-200 hover:bg-red-50 px-3 py-2 rounded-lg">
            Cancel
          </button>
        )}
        {exprData && (
          <button onClick={clearResults}
            className="text-sm text-slate-400 hover:text-red-500 border border-slate-200 hover:border-red-300 px-3 py-2 rounded-lg transition-colors">
            Clear
          </button>
        )}
      </div>
      <p className="text-xs text-slate-400">
        Upload a .csv/.xls/.xlsx file with one column per gene module (column header = module name, cells = gene symbols).
        Scores are computed on assay <strong>{assay}</strong> via Seurat's AddModuleScore.{' '}
        <a href="/examples/module_score_example.csv" download className="text-indigo-500 hover:underline">
          Download example CSV
        </a> (plasma_cells: XBP1, PRDM1, SDC1, JCHAIN, IRF4, MZB1).
      </p>

      {status === 'running' && log && (
        <pre className="p-3 bg-slate-900 text-slate-200 text-xs rounded-lg max-h-40 overflow-auto whitespace-pre-wrap">{log}</pre>
      )}
      {status === 'error' && errorMsg && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700 font-mono whitespace-pre-wrap">
          <span className="font-semibold not-italic">Error: </span>{errorMsg}
        </div>
      )}

      {modules.length > 0 && (
        <div className="border border-slate-200 rounded-lg">
          <div className="flex border-b border-slate-200 bg-slate-50">
            {([['heatmap', 'Heatmap'], ['feature', 'Feature Plot'], ['violin', 'Violin Plot']] as const).map(([key, label]) => (
              <button key={key} onClick={() => setSubTab(key)}
                className={`px-4 py-2 text-xs font-medium whitespace-nowrap border-b-2 transition-colors
                  ${subTab === key ? 'border-indigo-600 text-indigo-600 bg-white' : 'border-transparent text-slate-500 hover:text-slate-700 hover:bg-white'}`}>
                {label}
              </button>
            ))}
          </div>

          {subTab !== 'heatmap' && (
            <div className="px-4 pt-3 flex items-start gap-2 flex-wrap">
              <div className="text-xs font-semibold text-slate-400 uppercase tracking-wide mr-1 mt-1">
                Modules
                <button onClick={() => setSelectedModules(modules)} className="ml-2 text-indigo-500 hover:underline font-normal normal-case">all</button>
                <button onClick={() => setSelectedModules([])} className="ml-1 text-indigo-500 hover:underline font-normal normal-case">none</button>
              </div>
              {modules.map(m => (
                <label key={m} className="flex items-center gap-1 text-xs bg-slate-50 border border-slate-200 rounded px-2 py-1 cursor-pointer">
                  <input type="checkbox" checked={selectedModules.includes(m)}
                    onChange={e => setSelectedModules(prev => e.target.checked ? [...prev, m] : prev.filter(x => x !== m))} />
                  {m}
                </label>
              ))}
            </div>
          )}

          <div className="p-4 space-y-3">
            {subTab === 'heatmap' && heatmapData && (
              <>
                <div className="flex items-center gap-3">
                  <button onClick={handleDownloadHeatmapPdf}
                    className="px-3 py-2 text-sm border border-slate-300 rounded-lg hover:bg-slate-50 text-slate-600">
                    ↓ Download PDF (vector)
                  </button>
                  <RFigureButton build={() => buildHeatmapSpec({
                    rows: modules, cols: heatmapData.clusters, z: heatmapData.matrix,
                    xLabel: colorBy, yLabel: 'Module', legendTitle: 'z-score',
                    filename: `ModuleScore_Heatmap_${colorBy}`,
                  })} />
                </div>
                <Plot data={[{
                  type: 'heatmap' as const, x: heatmapData.clusters, y: modules, z: heatmapData.matrix,
                  colorscale: 'RdBu', reversescale: true, zmid: 0, colorbar: { title: 'z-score', thickness: 12 },
                }]} layout={{
                  width: 900, height: Math.max(320, modules.length * 32 + 140),
                  xaxis: { title: colorBy, type: 'category', tickangle: -45 },
                  yaxis: { title: 'Module', automargin: true },
                  margin: { t: 20, l: 160, r: 20, b: 100 },
                  paper_bgcolor: 'transparent', plot_bgcolor: 'transparent',
                }} config={{ responsive: false }}
                  onInitialized={(_: any, gd: any) => { heatmapRefs.current['heatmap'] = gd }}
                  onUpdate={(_: any, gd: any) => { heatmapRefs.current['heatmap'] = gd }} />
              </>
            )}
            {subTab === 'feature' && selectedModules.length > 0 && (
              <>
                <div className="flex items-center gap-3">
                  <button onClick={handleDownloadFeaturePdf}
                    className="px-3 py-2 text-sm border border-slate-300 rounded-lg hover:bg-slate-50 text-slate-600">
                    ↓ Download PDF (vector)
                  </button>
                  <RFigureButton build={() => {
                    if (!exprData || !red) return null
                    const idxMap = Object.fromEntries(cells.map((c, i) => [c, i]))
                    const metaIndex = Object.fromEntries(meta.cells.map((c: string, i: number) => [c, i]))
                    const colorVals = meta.metadata[colorBy] ?? []
                    return buildFeatureSpec({
                      reduction, x: red.x, y: red.y,
                      features: Object.fromEntries(selectedModules.map(m =>
                        [m, red.cells.map((c: string) => exprData[m][idxMap[c]] ?? 0)])),
                      labelGroup: red.cells.map((c: string) => String(colorVals[metaIndex[c]] ?? '')),
                      legendTitle: 'Module score',
                      filename: `ModuleScore_FeaturePlot_${selectedModules.join('_')}`,
                    })
                  }} />
                </div>
                {featureSection}
              </>
            )}
            {subTab === 'violin' && selectedModules.length > 0 && (
              <>
                <div className="flex items-center gap-3">
                  <button onClick={handleDownloadViolinPdf}
                    className="px-3 py-2 text-sm border border-slate-300 rounded-lg hover:bg-slate-50 text-slate-600">
                    ↓ Download PDF (vector)
                  </button>
                  <RFigureButton build={() => {
                    if (!exprData) return null
                    const idxMap = Object.fromEntries(cells.map((c, i) => [c, i]))
                    const colorVals: string[] = meta.metadata[colorBy] ?? []
                    return buildDistributionSpec({
                      kind: 'violin',
                      group: meta.cells.map((_: string, i: number) => String(colorVals[i] ?? '')),
                      groupLevels: [...new Set(colorVals)] as string[],
                      features: Object.fromEntries(selectedModules.map(m =>
                        [m, meta.cells.map((c: string) => exprData[m][idxMap[c]] ?? 0)])),
                      colors: catColorMap(colorVals), xLabel: colorBy, yLabel: 'Module score',
                      filename: `ModuleScore_ViolinPlot_${selectedModules.join('_')}`,
                    })
                  }} />
                </div>
                {violinSection}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
const ModuleScoreTabMemo = memo(ModuleScoreTab)

// ── DGE cluster gene-panel plots ─────────────────────────────────────────────
// Auto-fetches expression for a fixed gene list (the cluster's top markers) and
// renders it the same way FeaturePlotTab does — no manual gene input/Plot button,
// since the genes are already chosen for the user.
function DgeFeaturePlotPanel({ meta, reduction, assay, slot, sessionId, genes }: any) {
  const [exprData,   setExprData]   = useState<Record<string, number[]> | null>(null)
  const [cells,      setCells]      = useState<string[]>([])
  const [loading,    setLoading]    = useState(false)
  const [fetchError, setFetchError] = useState<string | null>(null)
  const plotRefs = useRef<Record<string, any>>({})
  const geneKey = genes.join(',')

  const red = meta.reductions[reduction]
  const validGenes = exprData ? Object.keys(exprData) : []
  const gridCols = validGenes.length === 0 ? 1 : validGenes.length === 1 ? 1 : validGenes.length <= 4 ? 2 : validGenes.length <= 9 ? 3 : 4
  const { w: panelW, h: panelH, dot: panelDot, fontSize: panelFontSize } = FP_PANEL_SIZES[gridCols]

  useEffect(() => {
    if (!geneKey) { setExprData(null); setCells([]); return }
    let cancelled = false
    setLoading(true); setFetchError(null)
    getGeneExpression(sessionId, geneKey, assay, slot)
      .then(res => { if (!cancelled) { setExprData(res.expression); setCells(res.cells) } })
      .catch((e: any) => { if (!cancelled) { setFetchError(e.response?.data?.detail || 'Failed to fetch expression'); setExprData(null) } })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [geneKey, assay, slot, sessionId])

  const plotSection = useMemo(() => {
    if (!exprData || !red) return null
    if (validGenes.length === 0) return null

    const cols = gridCols
    const w = panelW, h = panelH, dot = panelDot, fontSize = panelFontSize

    const idxMap        = Object.fromEntries(cells.map((c: string, i: number) => [c, i]))
    const n_cells  = red.cells.length
    const step     = n_cells > MAX_FP_POINTS ? n_cells / MAX_FP_POINTS : 1
    const subIdx   = Array.from({ length: Math.min(n_cells, MAX_FP_POINTS) }, (_, i) => Math.floor(i * step))
    const subX     = subIdx.map((i: number) => red.x[i])
    const subY     = subIdx.map((i: number) => red.y[i])

    return (
      <div style={{ display: 'grid', gridTemplateColumns: `repeat(${cols}, ${w}px)`, gap: 12 }}>
        {validGenes.map(gene => {
          const exprVals = exprData[gene]
          const allColor = red.cells.map((c: string) => exprVals[idxMap[c]] ?? 0)
          const subColor = subIdx.map((i: number) => allColor[i])
          const cmin = Math.min(...allColor)
          const cmax = Math.max(...allColor)

          const order = Array.from({ length: subColor.length }, (_, i) => i)
            .sort((a, b) => subColor[a] - subColor[b])
          const sortedX     = order.map(i => subX[i])
          const sortedY     = order.map(i => subY[i])
          const sortedColor = order.map(i => subColor[i])

          const markerTrace = {
            type: 'scatter' as const,
            mode: 'markers' as const,
            x: sortedX, y: sortedY,
            marker: {
              color: sortedColor,
              colorscale: [[0, '#d3d3d3'], [0.05, '#c6dbef'], [0.2, '#6baed6'], [0.5, '#2171b5'], [1, '#08306b']],
              cmin, cmax,
              size: dot, opacity: 0.85,
              showscale: true,
              colorbar: { thickness: 10, len: 0.55, x: 1.02 },
            },
            hoverinfo: 'skip' as const,
            name: gene,
          }

          return (
            <Plot key={`dge-fp-${gene}-${reduction}`} data={[markerTrace]} layout={{
              width: w, height: h,
              title: { text: gene, font: { size: fontSize } },
              xaxis: { title: `${reduction}_1`, showgrid: false, zeroline: false, constrain: 'domain', titlefont: { size: fontSize - 2 } },
              yaxis: { title: `${reduction}_2`, showgrid: false, zeroline: false, scaleanchor: 'x', scaleratio: 1, titlefont: { size: fontSize - 2 } },
              margin: { t: 40, l: 50, r: 55, b: 45 },
              paper_bgcolor: 'transparent', plot_bgcolor: 'transparent',
            }} config={{ responsive: false }}
              onInitialized={(_: any, gd: any) => { plotRefs.current[gene] = gd }}
              onUpdate={(_: any, gd: any) => { plotRefs.current[gene] = gd }} />
          )
        })}
      </div>
    )
  }, [exprData, cells, red, reduction, validGenes, gridCols, panelW, panelH, panelDot, panelFontSize])

  const [pdfExporting, setPdfExporting] = useState(false)
  async function handleDownloadPdf() {
    setPdfExporting(true)
    try { await downloadPlotGridPdf(validGenes, gridCols, panelW, panelH, plotRefs, 'FeaturePlot') }
    catch (e) { toast.error('Download failed: ' + String(e)) }
    finally { setPdfExporting(false) }
  }

  return (
    <div className="p-4 space-y-3">
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-slate-500">
          Top {genes.length} upregulated genes by log2FC: <span className="font-mono">{genes.join(', ')}</span>
        </p>
        {validGenes.length > 0 && (
          <div className="flex items-center gap-2">
            <button onClick={handleDownloadPdf} disabled={pdfExporting}
              className="px-3 py-1.5 text-xs border border-slate-300 rounded-lg hover:bg-slate-50 text-slate-600 disabled:opacity-50 whitespace-nowrap">
              {pdfExporting ? 'Exporting…' : '↓ Download PDF (vector)'}
            </button>
            <RFigureButton small build={() => {
              if (!exprData || !red) return null
              const idxMap = Object.fromEntries(cells.map((c: string, i: number) => [c, i]))
              return buildFeatureSpec({
                reduction, x: red.x, y: red.y,
                features: Object.fromEntries(validGenes.map(g =>
                  [g, red.cells.map((c: string) => exprData[g][idxMap[c]] ?? 0)])),
                filename: `FeaturePlot_${validGenes.join('_')}`,
              })
            }} />
          </div>
        )}
      </div>
      {loading && <p className="text-sm text-slate-400">Loading expression…</p>}
      {fetchError && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700 font-mono whitespace-pre-wrap">
          <span className="font-semibold not-italic">Error: </span>{fetchError}
        </div>
      )}
      {plotSection}
    </div>
  )
}

function DgeDistributionPlotPanel({ meta, assay, slot, colorBy, sessionId, genes, plotType }: any) {
  const [exprData,   setExprData]   = useState<Record<string, number[]> | null>(null)
  const [cells,      setCells]      = useState<string[]>([])
  const [loading,    setLoading]    = useState(false)
  const [fetchError, setFetchError] = useState<string | null>(null)
  const plotRefs = useRef<Record<string, any>>({})
  const geneKey = genes.join(',')

  const colorVals = meta.metadata[colorBy] ?? []
  const colorMap  = catColorMap(colorVals)
  const groups    = ([...new Set(colorVals)] as string[]).sort()
  const validGenes = exprData ? Object.keys(exprData) : []
  const gridCols   = validGenes.length === 0 ? 1 : validGenes.length === 1 ? 1 : validGenes.length <= 4 ? 2 : validGenes.length <= 9 ? 3 : 4
  const { w: panelW, h: panelH, fontSize: panelFontSize } = DIST_PANEL_SIZES[gridCols]
  const filenamePrefix = plotType === 'box' ? 'BoxPlot' : 'ViolinPlot'

  useEffect(() => {
    if (!geneKey) { setExprData(null); setCells([]); return }
    let cancelled = false
    setLoading(true); setFetchError(null)
    getGeneExpression(sessionId, geneKey, assay, slot)
      .then(res => { if (!cancelled) { setExprData(res.expression); setCells(res.cells) } })
      .catch((e: any) => { if (!cancelled) { setFetchError(e.response?.data?.detail || 'Failed to fetch expression'); setExprData(null) } })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [geneKey, assay, slot, sessionId])

  const plotSection = useMemo(() => {
    if (!exprData) return null
    if (validGenes.length === 0) return null

    const cols = gridCols
    const w = panelW, h = panelH, fontSize = panelFontSize
    const idxMap = Object.fromEntries(cells.map((c, i) => [c, i]))

    return (
      <div style={{ display: 'grid', gridTemplateColumns: `repeat(${cols}, ${w}px)`, gap: 12 }}>
        {validGenes.map(gene => {
          const traces = groups.map(grp => {
            const y = meta.cells
              .filter((_: string, i: number) => colorVals[i] === grp)
              .map((c: string) => exprData[gene][idxMap[c]] ?? 0)
            return plotType === 'box'
              ? { type: 'box' as const, name: String(grp), x0: String(grp), y, width: 0.7, boxmean: true, boxpoints: 'outliers' as const, marker: { color: colorMap[grp as string] } }
              : { type: 'violin' as const, name: String(grp), x0: String(grp), y, width: 0.85, box: { visible: true }, meanline: { visible: true }, marker: { color: colorMap[grp as string] }, points: false }
          })
          return (
            <Plot key={`dge-dist-${gene}`} data={traces} layout={{
              width: w, height: h,
              title: { text: gene, font: { size: fontSize } },
              xaxis: { title: colorBy, type: 'category', tickangle: -45, tickfont: { size: fontSize - 2 } },
              yaxis: { title: 'Expression', zeroline: false, titlefont: { size: fontSize - 1 } },
              violinmode: 'group',
              violingap: 0.15,
              boxmode: 'group',
              boxgap: 0.15,
              showlegend: false,
              margin: { t: 40, l: 55, r: 15, b: 90 },
              paper_bgcolor: 'transparent', plot_bgcolor: 'transparent',
            }} config={{ responsive: false }}
              onInitialized={(_: any, gd: any) => { plotRefs.current[gene] = gd }}
              onUpdate={(_: any, gd: any) => { plotRefs.current[gene] = gd }} />
          )
        })}
      </div>
    )
  }, [exprData, cells, meta, colorBy, colorVals, groups, colorMap, plotType, validGenes, gridCols, panelW, panelH, panelFontSize])

  const [pdfExporting, setPdfExporting] = useState(false)
  async function handleDownloadPdf() {
    setPdfExporting(true)
    try { await downloadPlotGridPdf(validGenes, gridCols, panelW, panelH, plotRefs, filenamePrefix) }
    catch (e) { toast.error('Download failed: ' + String(e)) }
    finally { setPdfExporting(false) }
  }

  return (
    <div className="p-4 space-y-3">
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-slate-500">
          Top {genes.length} upregulated genes by log2FC: <span className="font-mono">{genes.join(', ')}</span>
        </p>
        {validGenes.length > 0 && (
          <div className="flex items-center gap-2">
            <button onClick={handleDownloadPdf} disabled={pdfExporting}
              className="px-3 py-1.5 text-xs border border-slate-300 rounded-lg hover:bg-slate-50 text-slate-600 disabled:opacity-50 whitespace-nowrap">
              {pdfExporting ? 'Exporting…' : '↓ Download PDF (vector)'}
            </button>
            <RFigureButton small build={() => {
              if (!exprData) return null
              const idxMap = Object.fromEntries(cells.map((c: string, i: number) => [c, i]))
              return buildDistributionSpec({
                kind: plotType === 'box' ? 'box' : 'violin',
                group: meta.cells.map((_: string, i: number) => String(colorVals[i] ?? '')), groupLevels: groups,
                features: Object.fromEntries(validGenes.map(g =>
                  [g, meta.cells.map((c: string) => exprData[g][idxMap[c]] ?? 0)])),
                colors: colorMap, xLabel: colorBy, yLabel: 'Expression',
                filename: `${filenamePrefix}_${validGenes.join('_')}`,
              })
            }} />
          </div>
        )}
      </div>
      {loading && <p className="text-sm text-slate-400">Loading expression…</p>}
      {fetchError && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700 font-mono whitespace-pre-wrap">
          <span className="font-semibold not-italic">Error: </span>{fetchError}
        </div>
      )}
      {plotSection}
    </div>
  )
}

// ── DGE ───────────────────────────────────────────────────────────────────────
// Toggleable chips for picking one or more values of a metadata column — used by
// DGE — Condition2, where the values come from tab-local column choices rather
// than the sidebar's "Colour by".
function MetaValuePicker({ values, selected, onChange, disabled }: {
  values: string[]; selected: string[]; onChange: (v: string[]) => void; disabled?: string[]
}) {
  return (
    <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto">
      {values.map(v => {
        const on = selected.includes(v)
        const off = !on && disabled?.includes(v)
        return (
          <button key={v} type="button" disabled={off}
            onClick={() => onChange(on ? selected.filter(x => x !== v) : [...selected, v])}
            className={`px-2 py-0.5 rounded-full text-xs border transition-colors disabled:opacity-30 disabled:cursor-not-allowed
              ${on ? 'bg-indigo-600 border-indigo-600 text-white' : 'bg-white border-slate-300 text-slate-600 hover:border-indigo-400'}`}>
            {v}
          </button>
        )
      })}
    </div>
  )
}

function DGETab({ meta, assay, slot, colorBy, sessionId, mode, reduction, onDgeChanged }: any) {
  const [test,    setTest]    = useState('wilcox')
  const [ident1Raw, setIdent1Raw] = useState('')
  const [ident2Raw, setIdent2Raw] = useState('')
  const ident1 = ident1Raw.split(',').map(s => s.trim()).filter(Boolean)
  const ident2 = ident2Raw.split(',').map(s => s.trim()).filter(Boolean)
  // DGE — Condition2: first subset cells by one column (e.g. cluster 1), then compare
  // Group 1 vs Group 2 on a second column (e.g. demux group) within that subset.
  const [subsetBy,   setSubsetBy]   = useState<string>(colorBy)
  const [subsetVals, setSubsetVals] = useState<string[]>([])
  const [compareBy,  setCompareBy]  = useState<string>('')
  const groupBy = mode === 'conditions2' ? compareBy : colorBy
  const [rmTCR,   setRmTCR]   = useState(true)
  const [rmBCR,   setRmBCR]   = useState(true)
  const [minPct,  setMinPct]  = useState(0.01)
  const [pval,    setPval]    = useState(0.05)
  const [logfc,   setLogfc]   = useState(0.25)
  const [dgeResult, setDgeResult] = useState<DGEResult | null>(null)
  // Every tested gene (dgeResult.markers holds only those passing the cut-offs):
  // the volcano plot needs the non-significant genes too.
  const [allMarkers, setAllMarkers] = useState<Record<string, unknown>[]>([])
  // The metadata column the loaded result's groups come from.
  const [resultGroupBy, setResultGroupBy] = useState<string>('')
  const [loading,   setLoading]   = useState(false)
  const [log,       setLog]       = useState('')
  const [showExcluded, setShowExcluded] = useState(false)
  const [search,    setSearch]    = useState('')
  const [sortCol,   setSortCol]   = useState<string>('avg_log2FC')
  const [sortDir,   setSortDir]   = useState<1 | -1>(-1)
  const [cacheList, setCacheList] = useState<DgeCacheEntry[]>(
    (meta.dge_cache ?? []).filter((e: DgeCacheEntry) => e.mode === mode))
  const [showCache, setShowCache] = useState(true)
  const [loadedCacheKey, setLoadedCacheKey] = useState<string | null>(null)
  const [deletingKey, setDeletingKey] = useState<string | null>(null)
  // DGE runs as a background task so it can be cancelled mid-run (DESeq2 in
  // particular can take many minutes) — taskId is set while a fresh (non-cached) run
  // is in flight; cached runs resolve immediately with no task to poll/cancel.
  const [taskId, setTaskId] = useState<string | null>(null)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  // Live R stdout (streamed from the running container) plus a wall-clock timer —
  // DESeq2/MAST can go quiet for a long stretch mid-fit with no new log lines, so the
  // timer is what actually proves the run hasn't silently died vs. just being slow.
  const [runLog,     setRunLog]     = useState('')
  const [runFailed,  setRunFailed]  = useState(false)
  const [elapsedSec, setElapsedSec] = useState(0)
  const runLogRef = useRef<HTMLPreElement>(null)
  const elapsedRef = useRef<ReturnType<typeof setInterval> | null>(null)

  useEffect(() => {
    if (!taskId) { if (elapsedRef.current) clearInterval(elapsedRef.current); return }
    setElapsedSec(0)
    elapsedRef.current = setInterval(() => setElapsedSec(s => s + 1), 1000)
    return () => { if (elapsedRef.current) clearInterval(elapsedRef.current) }
  }, [taskId])

  const results = dgeResult?.markers ?? []

  // Categorical columns only — a continuous column (e.g. nCount_RNA) would offer
  // thousands of meaningless "values" to subset/compare on.
  const categoricalCols = useMemo(() => Object.keys(meta.metadata)
    .filter(c => new Set(meta.metadata[c]).size <= 200), [meta])
  const valuesOf = (col: string) => col
    ? [...new Set<string>((meta.metadata[col] ?? []).map(String))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    : []
  const subsetValOptions  = useMemo(() => valuesOf(subsetBy),  [meta, subsetBy])
  const compareValOptions = useMemo(() => valuesOf(compareBy), [meta, compareBy])
  const canRun = mode !== 'conditions2' || (subsetBy && subsetVals.length > 0 && compareBy && ident1.length > 0)

  async function refreshCacheList() {
    try {
      const list = await listDgeCache(sessionId)
      setCacheList(list.filter(e => e.mode === mode))
    } catch { /* non-fatal — cache panel just stays as-is */ }
  }

  // Cached runs for this Seurat object are available as soon as it's loaded,
  // even before the user presses Run — refetch once the session is known.
  useEffect(() => { refreshCacheList() }, [sessionId, mode])

  useEffect(() => {
    if (!taskId) return
    pollRef.current = setInterval(async () => {
      try {
        const res = await getDgeStatus(taskId)
        if (res.status === 'running') {
          if (res.log) {
            setRunLog(res.log)
            setTimeout(() => { if (runLogRef.current) runLogRef.current.scrollTop = runLogRef.current.scrollHeight }, 50)
          }
        } else if (res.status === 'done') {
          clearInterval(pollRef.current!)
          setTaskId(null)
          const filtered = res.markers.filter((r: any) =>
            r.p_val_adj <= pval && Math.abs(Number(r.avg_log2FC)) >= logfc)
          setDgeResult({ ...res, markers: filtered })
          setAllMarkers(res.markers)
          setLoadedCacheKey(res.cache_key ?? null)
          setLog(`Done — ${filtered.length} significant DEGs (${res.species} detected). TCR excluded: ${res.excluded_tcr.length}, BCR/Ig excluded: ${res.excluded_bcr.length}.`)
          setLoading(false)
          refreshCacheList()
          onDgeChanged?.()
        } else if (res.status === 'error') {
          clearInterval(pollRef.current!)
          setTaskId(null)
          if (res.log) setRunLog(res.log)
          setRunFailed(true)
          setLog('Error: ' + res.error)
          setLoading(false)
        } else if (res.status === 'cancelled') {
          clearInterval(pollRef.current!)
          setTaskId(null)
          setLoading(false)
        }
      } catch { /* transient poll failure — try again next tick */ }
    }, 3000)
    return () => { if (pollRef.current) clearInterval(pollRef.current) }
  }, [taskId])

  async function runAnalysis() {
    setLoading(true); setLog('Running…'); setRunLog(''); setRunFailed(false); setDgeResult(null); setAllMarkers([]); setLoadedCacheKey(null); setTaskId(null)
    try {
      const res = await startDGE({
        session_id: sessionId, mode, group_by: groupBy,
        assay, slot, test_use: test,
        ident1: ident1.length ? ident1.join(',') : undefined,
        ident2: ident2.length ? ident2.join(',') : undefined,
        ...(mode === 'conditions2' ? { subset_by: subsetBy, subset_values: subsetVals.join(',') } : {}),
        rm_tcr: rmTCR, rm_bcr: rmBCR, min_pct: minPct,
        pval_cutoff: pval, logfc_cutoff: logfc,
      })
      if (res.cached) {
        const filtered = res.markers.filter((r: any) =>
          r.p_val_adj <= pval && Math.abs(Number(r.avg_log2FC)) >= logfc)
        setDgeResult({ ...res, markers: filtered })
        setAllMarkers(res.markers)
        setResultGroupBy(groupBy)
        setLoadedCacheKey(res.cache_key ?? null)
        setLog(`Loaded from cache — ${filtered.length} significant DEGs (${res.species} detected). TCR excluded: ${res.excluded_tcr.length}, BCR/Ig excluded: ${res.excluded_bcr.length}.`)
        refreshCacheList()
        onDgeChanged?.()
        setLoading(false)
      } else {
        setResultGroupBy(groupBy)
        setTaskId(res.task_id)
        setLog('Running…')
      }
    } catch (e: any) { setLog('Error: ' + (e.response?.data?.detail || e.message)); setLoading(false) }
  }

  async function cancelAnalysis() {
    if (!taskId) return
    try { await cancelDGE(taskId) } catch { /* best-effort — poll loop will also stop on its own */ }
    if (pollRef.current) clearInterval(pollRef.current)
    setTaskId(null)
    setLoading(false)
    setLog(prev => prev + '\n[Cancelled by user]')
  }

  async function loadCachedEntry(entry: DgeCacheEntry) {
    setLoading(true); setLog('Loading cached result…'); setDgeResult(null); setAllMarkers([]); setLoadedCacheKey(null)
    try {
      const cached = await loadDgeCacheEntry(sessionId, entry.cache_key)
      setTest(cached.test_use)
      setRmTCR(cached.rm_tcr); setRmBCR(cached.rm_bcr)
      setMinPct(cached.min_pct)
      setPval(cached.pval_cutoff); setLogfc(cached.logfc_cutoff)
      if (mode === 'conditions' || mode === 'conditions2') {
        setIdent1Raw(cached.ident1 ?? ''); setIdent2Raw(cached.ident2 ?? '')
      }
      if (mode === 'conditions2') {
        setSubsetBy(cached.subset_by ?? '')
        setSubsetVals((cached.subset_values ?? '').split(',').map(v => v.trim()).filter(Boolean))
        setCompareBy(cached.group_by)
      }
      const filtered = cached.result.markers.filter((r: any) =>
        r.p_val_adj <= cached.pval_cutoff && Math.abs(Number(r.avg_log2FC)) >= cached.logfc_cutoff)
      setDgeResult({ ...cached.result, markers: filtered })
      setAllMarkers(cached.result.markers)
      setResultGroupBy(cached.group_by)
      setLoadedCacheKey(cached.cache_key)
      setLog(`Loaded from cache (run at ${new Date(cached.created_at).toLocaleString()}) — ${filtered.length} significant DEGs (${cached.species} detected).`)
    } catch (e: any) { setLog('Error: ' + (e.response?.data?.detail || e.message)) }
    finally { setLoading(false) }
  }

  async function deleteCachedEntry(entry: DgeCacheEntry) {
    if (!window.confirm(`Delete cached result "${entry.source_label}"? This can't be undone — re-running the same settings will recompute it.`)) return
    setDeletingKey(entry.cache_key)
    try {
      await deleteDgeCacheEntry(sessionId, entry.cache_key)
      setCacheList(prev => prev.filter(e => e.cache_key !== entry.cache_key))
      if (loadedCacheKey === entry.cache_key) setLoadedCacheKey(null)
      onDgeChanged?.()
    } catch (e: any) { toast.error(e.response?.data?.detail || 'Failed to delete cached result') }
    finally { setDeletingKey(null) }
  }

  const clusters    = useMemo(() => [...new Set(results.map((r: any) => r.cluster))].sort(), [results])
  const [activeTab, setActiveTab] = useState<string>('')

  // auto-select first tab when results arrive
  useMemo(() => { if (clusters.length > 0) setActiveTab(String(clusters[0])) }, [clusters])

  const logfcNote = mode === 'clusters'
    ? 'avg_log2FC > 0: higher in this cluster vs all others. avg_log2FC < 0: lower in this cluster.'
    : mode === 'conditions2'
      ? 'Cells are first restricted to the selected subset, then Group 1 is compared with Group 2 within it. avg_log2FC > 0: higher in Group 1 vs Group 2. avg_log2FC < 0: lower in Group 1.'
      : 'avg_log2FC > 0: higher in Group 1 vs Group 2. avg_log2FC < 0: lower in Group 1.'

  const DGE_COLS = ['gene','p_val','p_val_adj','avg_log2FC','pct.1','pct.2']

  function downloadCSV(rows: any[], filename: string) {
    const header = DGE_COLS.join(',')
    const body   = rows.map(r => DGE_COLS.map(c => JSON.stringify(r[c] ?? '')).join(',')).join('\r\n')
    const blob   = new Blob([`${header}\r\n${body}`], { type: 'text/csv' })
    const a      = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: filename })
    a.click(); URL.revokeObjectURL(a.href)
  }

  return (
    <div className="p-4 space-y-4">
      {/* Controls */}
      <div className="bg-slate-50 rounded-lg p-4 space-y-3">
        <div className="flex flex-wrap gap-4 items-end">
          <div>
            <label className="text-xs text-slate-500 block mb-1">Test</label>
            <select value={test} onChange={e => setTest(e.target.value)}
              className="border border-slate-300 rounded px-2 py-1 text-sm">
              {['wilcox','t','MAST','DESeq2'].map(t => <option key={t}>{t}</option>)}
            </select>
          </div>
          <div>
            <label className="text-xs text-slate-500 block mb-1" title="Minimum fraction of cells expressing a gene in either group for it to be tested — passed straight through to FindMarkers/FindAllMarkers, so it changes which genes actually get tested (unlike the display-only filters below).">min.pct ≥</label>
            <input type="number" value={minPct} step={0.01} min={0} max={1}
              onChange={e => setMinPct(Number(e.target.value))}
              className="border border-slate-300 rounded px-2 py-1 text-sm w-24" />
          </div>
          <div>
            <label className="text-xs text-slate-500 block mb-1">adj. p-val ≤</label>
            <input type="number" value={pval} step={0.01} min={0} max={1}
              onChange={e => setPval(Number(e.target.value))}
              className="border border-slate-300 rounded px-2 py-1 text-sm w-24" />
          </div>
          <div>
            <label className="text-xs text-slate-500 block mb-1">|log2FC| ≥</label>
            <input type="number" value={logfc} step={0.05} min={0}
              onChange={e => setLogfc(Number(e.target.value))}
              className="border border-slate-300 rounded px-2 py-1 text-sm w-24" />
          </div>
          {mode === 'conditions' && (
            <>
              <div>
                <label className="text-xs text-slate-500 block mb-1">Group 1 <span className="text-slate-400">(comma-separated)</span></label>
                <input value={ident1Raw} onChange={e => setIdent1Raw(e.target.value)}
                  placeholder="e.g. 0,1,3"
                  className="border border-slate-300 rounded px-2 py-1 text-sm w-36 focus:outline-none focus:ring-1 focus:ring-indigo-400" />
              </div>
              <div>
                <label className="text-xs text-slate-500 block mb-1">Group 2 <span className="text-slate-400">(leave blank = all others)</span></label>
                <input value={ident2Raw} onChange={e => setIdent2Raw(e.target.value)}
                  placeholder="e.g. 2,4"
                  className="border border-slate-300 rounded px-2 py-1 text-sm w-36 focus:outline-none focus:ring-1 focus:ring-indigo-400" />
              </div>
            </>
          )}
          {mode === 'conditions2' && (
            <div className="w-full grid grid-cols-1 md:grid-cols-2 gap-3">
              <div className="bg-white border border-slate-200 rounded-lg p-3 space-y-2">
                <div className="text-xs font-semibold text-slate-600">Condition 1 — subset cells</div>
                <div className="flex items-center gap-2">
                  <label className="text-xs text-slate-500">Column</label>
                  <select value={subsetBy} onChange={e => { setSubsetBy(e.target.value); setSubsetVals([]) }}
                    className="border border-slate-300 rounded px-2 py-1 text-sm">
                    <option value="">— select —</option>
                    {categoricalCols.map(c => <option key={c} value={c}>{c}</option>)}
                  </select>
                </div>
                {subsetBy && (
                  <>
                    <label className="text-xs text-slate-500 block">Keep cells where <b>{subsetBy}</b> is:</label>
                    <MetaValuePicker values={subsetValOptions} selected={subsetVals} onChange={setSubsetVals} />
                  </>
                )}
              </div>
              <div className="bg-white border border-slate-200 rounded-lg p-3 space-y-2">
                <div className="text-xs font-semibold text-slate-600">Condition 2 — compare groups</div>
                <div className="flex items-center gap-2">
                  <label className="text-xs text-slate-500">Column</label>
                  <select value={compareBy} onChange={e => { setCompareBy(e.target.value); setIdent1Raw(''); setIdent2Raw('') }}
                    className="border border-slate-300 rounded px-2 py-1 text-sm">
                    <option value="">— select —</option>
                    {categoricalCols.filter(c => c !== subsetBy).map(c => <option key={c} value={c}>{c}</option>)}
                  </select>
                </div>
                {compareBy && (
                  <>
                    <label className="text-xs text-slate-500 block">Group 1</label>
                    <MetaValuePicker values={compareValOptions} selected={ident1} disabled={ident2}
                      onChange={v => setIdent1Raw(v.join(','))} />
                    <label className="text-xs text-slate-500 block">Group 2 <span className="text-slate-400">(none selected = all others in the subset)</span></label>
                    <MetaValuePicker values={compareValOptions} selected={ident2} disabled={ident1}
                      onChange={v => setIdent2Raw(v.join(','))} />
                  </>
                )}
              </div>
            </div>
          )}
          <div className="flex gap-4 items-center text-sm">
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={rmTCR} onChange={e => setRmTCR(e.target.checked)} />
              <span>Remove TCR genes</span>
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={rmBCR} onChange={e => setRmBCR(e.target.checked)} />
              <span>Remove BCR/Ig genes</span>
            </label>
          </div>
          <button onClick={runAnalysis} disabled={loading || !canRun}
            title={canRun ? undefined : 'Select a subset column + value(s), a comparison column, and Group 1'}
            className="bg-indigo-600 hover:bg-indigo-700 text-white px-4 py-2 rounded text-sm disabled:opacity-50">
            {taskId ? `Running… ${elapsedSec}s` : loading ? 'Running…' : mode === 'clusters' ? 'FindAllMarkers' : 'FindMarkers'}
          </button>
          {taskId && (
            <button onClick={cancelAnalysis}
              className="px-4 py-2 border border-red-300 text-red-600 text-sm font-medium rounded hover:bg-red-50 transition-colors">
              Cancel
            </button>
          )}
          {dgeResult && (
            <button onClick={() => { setDgeResult(null); setLog(''); setRunLog('') }}
              className="text-sm text-slate-400 hover:text-red-500 border border-slate-200 hover:border-red-300 px-3 py-2 rounded transition-colors">
              Clear
            </button>
          )}
        </div>
        {/* Live R output — proves the run is actually progressing (not stuck) during
            slow tests like DESeq2/MAST, which can go quiet for a long stretch mid-fit
            with nothing but the elapsed timer above to go on between log lines. Stays
            visible after a failure too, since that's exactly when it's most useful. */}
        {(taskId || (runFailed && runLog)) && (
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-slate-600">R log</span>
              {taskId
                ? <span className="text-xs text-amber-600 animate-pulse">● running… {elapsedSec}s elapsed</span>
                : <span className="text-xs text-red-600">✗ error</span>}
            </div>
            <pre ref={runLogRef}
              className="text-xs font-mono bg-slate-900 text-slate-100 rounded-lg p-3 overflow-auto max-h-48 whitespace-pre-wrap leading-relaxed">
              {runLog || '(waiting for output…)'}
            </pre>
          </div>
        )}
        {!taskId && log && <p className="text-xs text-slate-500 font-mono">{log}</p>}
        <p className="text-xs text-slate-400 italic">ℹ {logfcNote}</p>
      </div>

      {/* Cached results — lets users load a previous run instead of re-running FindMarkers/FindAllMarkers */}
      <div className="bg-white rounded-lg border border-slate-200 overflow-hidden">
        <button onClick={() => setShowCache(v => !v)}
          className="w-full flex items-center justify-between px-4 py-3 text-sm font-medium text-slate-700 hover:bg-slate-50">
          <span>Cached results{cacheList.length > 0 ? ` (${cacheList.length})` : ''}</span>
          <span className="text-slate-400">{showCache ? '▲' : '▼'}</span>
        </button>
        {showCache && (
          <div className="border-t border-slate-200">
            {cacheList.length === 0 ? (
              <p className="px-4 py-3 text-xs text-slate-400 italic">
                No cached {mode === 'clusters' ? 'FindAllMarkers' : 'FindMarkers'} runs yet for this data — run the analysis above to create one. Once run, it's cached here so it doesn't need to be re-run.
              </p>
            ) : (
              <div className="divide-y divide-slate-100">
                {cacheList.map(entry => (
                  <div key={entry.cache_key}
                    className={`flex flex-wrap items-center gap-x-4 gap-y-1.5 px-4 py-2.5 text-xs ${loadedCacheKey === entry.cache_key ? 'bg-indigo-50' : ''}`}>
                    <span className="font-medium text-slate-700 truncate max-w-[220px]" title={entry.source_label}>
                      {entry.source_label}
                    </span>
                    <span className="text-slate-400">{entry.assay} / {entry.slot}</span>
                    {mode === 'clusters' ? (
                      <span className="text-slate-500">Group by: <b>{entry.group_by}</b></span>
                    ) : (
                      <span className="text-slate-500">
                        {entry.subset_by && <><b>{entry.subset_by}</b> ∈ {entry.subset_values} <span className="text-slate-400">·</span> </>}
                        <b>{entry.group_by}</b>: {entry.ident1 || '(all)'} <span className="text-slate-400">vs</span> {entry.ident2 || 'others'}
                      </span>
                    )}
                    <span className="text-slate-500">{entry.test_use}</span>
                    {entry.rm_tcr && <span className="px-1.5 py-0.5 bg-purple-100 text-purple-700 rounded-full">TCR removed</span>}
                    {entry.rm_bcr && <span className="px-1.5 py-0.5 bg-blue-100 text-blue-700 rounded-full">BCR removed</span>}
                    <span className="text-slate-500">min.pct ≥ {entry.min_pct}</span>
                    <span className="text-slate-500">p ≤ {entry.pval_cutoff}, |log2FC| ≥ {entry.logfc_cutoff}</span>
                    <span className="text-slate-500">{entry.n_significant}/{entry.n_markers} sig.</span>
                    <span className="text-slate-400">({entry.species})</span>
                    <span className="text-slate-400">{new Date(entry.created_at).toLocaleString()}</span>
                    <button onClick={() => loadCachedEntry(entry)} disabled={loading || deletingKey === entry.cache_key}
                      className="ml-auto text-indigo-600 hover:underline font-medium disabled:opacity-50">
                      {loadedCacheKey === entry.cache_key ? 'Loaded' : 'Load'}
                    </button>
                    <button onClick={() => deleteCachedEntry(entry)} disabled={loading || deletingKey === entry.cache_key}
                      className="text-slate-400 hover:text-red-500 font-medium disabled:opacity-50">
                      {deletingKey === entry.cache_key ? 'Deleting…' : 'Delete'}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Tabset results */}
      {/* Excluded genes table */}
      {dgeResult && (rmTCR || rmBCR) && (dgeResult.excluded_tcr.length > 0 || dgeResult.excluded_bcr.length > 0) && (
        <div className="bg-white rounded-lg border border-slate-200 overflow-hidden">
          <button onClick={() => setShowExcluded(v => !v)}
            className="w-full flex items-center justify-between px-4 py-3 text-sm font-medium text-slate-700 hover:bg-slate-50">
            <span>
              Excluded genes
              {rmTCR && <span className="ml-2 px-2 py-0.5 bg-purple-100 text-purple-700 rounded-full text-xs">TCR: {dgeResult.excluded_tcr.length}</span>}
              {rmBCR && <span className="ml-2 px-2 py-0.5 bg-blue-100 text-blue-700 rounded-full text-xs">BCR/Ig: {dgeResult.excluded_bcr.length}</span>}
              <span className="ml-2 text-xs text-slate-400">({dgeResult.species})</span>
            </span>
            <span className="text-slate-400">{showExcluded ? '▲' : '▼'}</span>
          </button>
          {showExcluded && (
            <div className="border-t border-slate-200 p-4">
              <div className="flex gap-6">
                {rmTCR && dgeResult.excluded_tcr.length > 0 && (
                  <div className="flex-1">
                    <div className="text-xs font-semibold text-purple-700 mb-2">TCR genes ({dgeResult.excluded_tcr.length})</div>
                    <div className="max-h-48 overflow-y-auto rounded border border-slate-100">
                      <table className="w-full text-xs">
                        <thead className="bg-slate-50 border-b sticky top-0">
                          <tr><th className="text-left px-3 py-1.5 font-medium">Gene</th></tr>
                        </thead>
                        <tbody className="divide-y">
                          {dgeResult.excluded_tcr.map(g => (
                            <tr key={g} className="hover:bg-slate-50">
                              <td className="px-3 py-1 font-mono">{g}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
                {rmBCR && dgeResult.excluded_bcr.length > 0 && (
                  <div className="flex-1">
                    <div className="text-xs font-semibold text-blue-700 mb-2">BCR/Ig genes ({dgeResult.excluded_bcr.length})</div>
                    <div className="max-h-48 overflow-y-auto rounded border border-slate-100">
                      <table className="w-full text-xs">
                        <thead className="bg-slate-50 border-b sticky top-0">
                          <tr><th className="text-left px-3 py-1.5 font-medium">Gene</th></tr>
                        </thead>
                        <tbody className="divide-y">
                          {dgeResult.excluded_bcr.map(g => (
                            <tr key={g} className="hover:bg-slate-50">
                              <td className="px-3 py-1 font-mono">{g}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {allMarkers.length > 0 && (mode === 'conditions' || mode === 'conditions2') && (
        <DgeVolcano rows={allMarkers} pval={pval} logfc={logfc}
          group1={ident1.join(', ') || 'Group 1'} group2={ident2.join(', ') || 'rest'} />
      )}

      {results.length > 0 && mode === 'clusters' && (
        <DgeMarkerOverview markers={results} groupBy={resultGroupBy || colorBy}
          meta={meta} assay={assay} slot={slot} sessionId={sessionId} />
      )}

      {results.length > 0 && (
        <div className="bg-white rounded-lg border border-slate-200 overflow-hidden">
          {/* Tab strip */}
          <div className="flex overflow-x-auto border-b border-slate-200 bg-slate-50">
            {clusters.map(cl => {
              const n = results.filter((r: any) => r.cluster === cl).length
              return (
                <button key={String(cl)}
                  onClick={() => setActiveTab(String(cl))}
                  className={`px-4 py-2.5 text-xs font-medium whitespace-nowrap border-b-2 transition-colors
                    ${activeTab === String(cl)
                      ? 'border-indigo-600 text-indigo-600 bg-white'
                      : 'border-transparent text-slate-500 hover:text-slate-700 hover:bg-white'}`}>
                  {mode === 'clusters' ? `Cluster ${cl}` : String(cl)}
                  <span className="ml-1.5 text-slate-400">({n})</span>
                </button>
              )
            })}
            {/* Download all */}
            <div className="ml-auto px-3 flex items-center">
              <button onClick={() => downloadCSV(results, `dge_all.csv`)}
                className="text-xs text-slate-400 hover:text-indigo-600">⬇ All CSV</button>
            </div>
          </div>

          {/* Search + Active cluster table (+ Feature/Violin/Box plots for clusters mode) */}
          {clusters.filter(cl => String(cl) === activeTab).map(cl => (
            <DgeClusterResultPanel key={String(cl)} cl={cl} results={results} mode={mode}
              search={search} setSearch={setSearch}
              sortCol={sortCol} sortDir={sortDir} setSortCol={setSortCol} setSortDir={setSortDir}
              downloadCSV={downloadCSV}
              meta={meta} assay={assay} slot={slot} colorBy={colorBy} reduction={reduction} sessionId={sessionId} />
          ))}
        </div>
      )}
    </div>
  )
}
const DGETabMemo = memo(DGETab)

// ── DGE — Clusters: marker overview ───────────────────────────────────────────
// The top N positive markers of every cluster in one figure, as a Seurat-style
// dot plot (dot size = % of cells expressing, colour = scaled mean expression)
// or a heatmap of the scaled mean per cluster. Statistics come from the server
// (/explore/gene-summary) over every cell.
function DgeMarkerOverview({ markers, groupBy, meta, assay, slot, sessionId }: {
  markers: Record<string, unknown>[]; groupBy: string; meta: any
  assay: string; slot: string; sessionId: string
}) {
  const [view,   setView]   = useState<'dot' | 'heatmap'>('dot')
  const [topN,   setTopN]   = useState(5)
  const [rankBy, setRankBy] = useState<'log2fc' | 'padj'>('log2fc')
  const [summary, setSummary] = useState<GeneSummary | null>(null)
  const [loading, setLoading] = useState(false)
  const [error,   setError]   = useState<string | null>(null)
  const plotRefs = useRef<Record<string, any>>({})

  const natural = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true })
  const groupVals: unknown[] = meta.metadata[groupBy] ?? []
  const levels = useMemo(() => [...new Set(groupVals
    .filter(v => v != null && String(v) !== '').map(String))].sort(natural), [groupVals])

  // Genes in cluster order; a gene that marks two clusters is shown once, under
  // the first (as Seurat's DotPlot needs unique features).
  const { genes, geneCluster } = useMemo(() => {
    const seen = new Set<string>()
    const genes: string[] = [], geneCluster: string[] = []
    for (const cl of levels) {
      const top = markers
        .filter((r: any) => String(r.cluster) === cl && Number(r.avg_log2FC) > 0)
        .sort((a: any, b: any) => rankBy === 'padj'
          ? Number(a.p_val_adj) - Number(b.p_val_adj) || Number(b.avg_log2FC) - Number(a.avg_log2FC)
          : Number(b.avg_log2FC) - Number(a.avg_log2FC))
      let k = 0
      for (const r of top) {
        if (k >= topN) break
        const g = String(r.gene)
        if (seen.has(g)) continue
        seen.add(g); genes.push(g); geneCluster.push(cl); k++
      }
    }
    return { genes, geneCluster }
  }, [markers, levels, topN, rankBy])

  const geneKey = genes.join(',')
  useEffect(() => {
    if (!genes.length || !levels.length) { setSummary(null); return }
    let cancelled = false
    setLoading(true); setError(null)
    const idx = new Map(levels.map((l, i) => [l, i]))
    getGeneSummary({
      session_id: sessionId, genes, assay, slot, cells: meta.cells, levels,
      groups: groupVals.map(v => (v == null ? -1 : idx.get(String(v)) ?? -1)),
    })
      .then(res => { if (!cancelled) setSummary(res) })
      .catch((e: any) => { if (!cancelled) { setSummary(null); setError(e.response?.data?.detail || e.message || 'Failed to summarise expression') } })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [geneKey, groupBy, assay, slot, sessionId, levels])

  const missingCols = !meta.metadata[groupBy]
  const tabCls = (on: boolean) => `px-3 py-1 text-xs rounded border ${on
    ? 'bg-indigo-600 border-indigo-600 text-white' : 'bg-white border-slate-300 text-slate-600 hover:border-indigo-400'}`

  const plot = useMemo(() => {
    if (!summary) return null
    const g = summary.genes, lv = summary.levels
    if (view === 'dot') {
      const x: number[] = [], y: string[] = [], size: number[] = [], color: (number | null)[] = [], text: string[] = []
      g.forEach((gene, i) => lv.forEach((l, k) => {
        const pct = summary.pct[i][k]
        if (pct == null || pct <= 0) return
        x.push(i); y.push(l); size.push(pct); color.push(summary.z[i][k])
        text.push(`<b>${gene}</b> in ${l}<br>${pct.toFixed(1)}% expressing<br>scaled mean: ${(summary.z[i][k] ?? 0).toFixed(2)}`)
      }))
      const maxPx = 16
      const width = Math.max(560, g.length * 20 + 220)
      const height = Math.max(260, lv.length * 26 + 150)
      const sizeKeys = [25, 50, 75, 100].map(p => ({
        type: 'scatter' as const, mode: 'markers' as const, x: [null], y: [null],
        name: `${p}%`, legendgroup: 'size', showlegend: true, hoverinfo: 'skip' as const,
        marker: { size: Math.sqrt(p / 100) * maxPx, color: '#888' },
      }))
      return (
        <div className="overflow-x-auto">
          <Plot key="marker-dot"
            onInitialized={(_: any, gd: any) => { plotRefs.current['markers'] = gd }}
            onUpdate={(_: any, gd: any) => { plotRefs.current['markers'] = gd }}
            data={[{
              type: 'scatter', mode: 'markers', x, y, text, hovertemplate: '%{text}<extra></extra>',
              showlegend: false,
              marker: {
                size: size.map(p => Math.sqrt(p / 100) * maxPx), color,
                colorscale: [[0, '#d3d3d3'], [1, '#1f3fbf']], cmin: -2.5, cmax: 2.5,
                showscale: true, colorbar: { title: { text: 'Scaled<br>expression' }, thickness: 10, len: 0.5, y: 0.25, yanchor: 'middle' },
                line: { width: 0 },
              },
            }, ...sizeKeys]}
            layout={{
              width, height, margin: { t: 10, l: 90, r: 30, b: 90 },
              xaxis: { tickmode: 'array', tickvals: g.map((_, i) => i), ticktext: g.map(s => `<i>${s}</i>`),
                       tickangle: -90, range: [-0.7, g.length - 0.3], showgrid: true, gridcolor: '#f1f1f1', zeroline: false },
              yaxis: { type: 'category', categoryorder: 'array', categoryarray: [...lv].reverse(),
                       title: { text: groupBy }, showgrid: true, gridcolor: '#f1f1f1' },
              legend: { title: { text: '% expressing' }, itemsizing: 'trace', x: 1.02, y: 1, yanchor: 'top' },
              paper_bgcolor: 'transparent', plot_bgcolor: 'transparent', font: { size: 11 },
            }}
            config={{ displayModeBar: false }} />
        </div>
      )
    }
    const height = Math.max(300, g.length * 14 + 120)
    return (
      <div className="overflow-x-auto">
        <Plot key="marker-heat"
          onInitialized={(_: any, gd: any) => { plotRefs.current['markers'] = gd }}
          onUpdate={(_: any, gd: any) => { plotRefs.current['markers'] = gd }}
          data={[{
            type: 'heatmap', z: summary.z, x: lv, y: g.map(s => `<i>${s}</i>`),
            colorscale: [[0, '#2166ac'], [0.5, '#ffffff'], [1, '#b2182b']], zmin: -2.5, zmax: 2.5, zmid: 0,
            xgap: 1, ygap: 1,
            colorbar: { title: { text: 'Scaled<br>expression' }, thickness: 10, len: 0.4 },
            hovertemplate: '%{y} in %{x}<br>scaled mean: %{z:.2f}<extra></extra>',
          }]}
          layout={{
            width: Math.max(420, lv.length * 32 + 220), height,
            margin: { t: 10, l: 110, r: 20, b: 70 },
            xaxis: { type: 'category', title: { text: groupBy }, tickangle: lv.length > 8 ? -45 : 0 },
            yaxis: { autorange: 'reversed', type: 'category' },
            paper_bgcolor: 'transparent', plot_bgcolor: 'transparent', font: { size: 11 },
          }}
          config={{ displayModeBar: false }} />
      </div>
    )
  }, [summary, view, groupBy])

  return (
    <div className="bg-white rounded-lg border border-slate-200 p-4 space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <h4 className="text-sm font-medium text-slate-700">Top markers per cluster</h4>
        <div className="flex gap-1">
          <button className={tabCls(view === 'dot')} onClick={() => setView('dot')}>Dot plot</button>
          <button className={tabCls(view === 'heatmap')} onClick={() => setView('heatmap')}>Heatmap</button>
        </div>
        <label className="text-xs text-slate-500 flex items-center gap-1">
          Top
          <select value={topN} onChange={e => setTopN(Number(e.target.value))}
            className="border border-slate-300 rounded px-1 py-0.5 text-xs">
            {[2, 3, 5, 10, 15].map(n => <option key={n} value={n}>{n}</option>)}
          </select>
          per cluster, by
          <select value={rankBy} onChange={e => setRankBy(e.target.value as any)}
            className="border border-slate-300 rounded px-1 py-0.5 text-xs">
            <option value="log2fc">log2FC</option>
            <option value="padj">adjusted p</option>
          </select>
        </label>
        {summary && (
          <div className="ml-auto">
            <RFigureButton small build={() => view === 'dot'
              ? buildMarkerDotplotSpec({
                  genes: summary.genes, groups: summary.levels, pct: summary.pct, z: summary.z,
                  groupLabel: groupBy, filename: `MarkerDotPlot_${groupBy}_top${topN}`,
                })
              : buildHeatmapSpec({
                  rows: summary.genes, cols: summary.levels, z: summary.z as number[][],
                  xLabel: groupBy, yLabel: '', legendTitle: 'Scaled\nexpression',
                  rowMm: 3.2, italicRows: true, filename: `MarkerHeatmap_${groupBy}_top${topN}`,
                })} />
          </div>
        )}
      </div>
      {missingCols ? (
        <p className="text-xs text-amber-600">The column "{groupBy}" this result was computed on is not in the loaded object.</p>
      ) : genes.length === 0 ? (
        <p className="text-xs text-slate-400 italic">No upregulated markers pass the current filters.</p>
      ) : null}
      {loading && <p className="text-sm text-slate-400">Summarising expression of {genes.length} genes over all cells…</p>}
      {error && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700 whitespace-pre-wrap">{error}</div>
      )}
      {!loading && plot}
      {summary && (
        <p className="text-xs text-slate-400">
          {summary.genes.length} genes ({assay}, {slot}), grouped by {groupBy}; a gene that marks several clusters is shown once.
          Scaled expression: per-gene z-score of the mean across clusters, clipped to ±2.5 (Seurat DotPlot).
          {geneCluster.length > summary.genes.length && ' Some genes were not found in this assay.'}
        </p>
      )}
    </div>
  )
}

// ── DGE volcano ───────────────────────────────────────────────────────────────
// Every tested gene: significant ones (p_adj <= cut-off and |log2FC| >= cut-off)
// coloured by direction, the rest grey, with the cut-offs as dashed lines.
function DgeVolcano({ rows, pval, logfc, group1, group2 }: {
  rows: Record<string, unknown>[]; pval: number; logfc: number; group1: string; group2: string
}) {
  const [nLabel,  setNLabel]  = useState(10)
  const [extraRaw, setExtraRaw] = useState('')
  const volcanoRefs = useRef<Record<string, any>>({})

  const v = useMemo(() => {
    const valid = rows.filter((r: any) => r.avg_log2FC != null && r.p_val_adj != null)
    // p_adj underflows to 0 for the strongest genes; put them at the smallest
    // non-zero p_adj so they sit at the top instead of at infinity.
    const minPos = valid.reduce((m: number, r: any) => {
      const p = Number(r.p_val_adj); return p > 0 && p < m ? p : m
    }, 1)
    const nCapped = valid.filter((r: any) => Number(r.p_val_adj) <= 0).length
    const gene = valid.map((r: any) => String(r.gene))
    const x    = valid.map((r: any) => Number(r.avg_log2FC))
    const padj = valid.map((r: any) => Math.max(Number(r.p_val_adj), minPos))
    const y    = padj.map(p => -Math.log10(p))
    const sig  = valid.map((_, i) => (padj[i] <= pval && Math.abs(x[i]) >= logfc) ? Math.sign(x[i]) : 0)
    // Label the most significant genes on each side (ties broken by fold change),
    // not the largest fold changes, which favour rarely expressed genes.
    const rank = (dir: number) => valid.map((_, i) => i)
      .filter(i => sig[i] === dir)
      .sort((a, b) => padj[a] - padj[b] || Math.abs(x[b]) - Math.abs(x[a]))
    return { gene, x, y, sig, padj, nCapped, up: rank(1), down: rank(-1) }
  }, [rows, pval, logfc])

  const extra = extraRaw.split(/[\s,;]+/).map(s => s.trim()).filter(Boolean)
  const geneIdx = useMemo(() => new Map(v.gene.map((g, i) => [g.toLowerCase(), i])), [v])
  const extraIdx = extra.map(g => geneIdx.get(g.toLowerCase())).filter((i): i is number => i != null)
  const missing  = extra.filter(g => !geneIdx.has(g.toLowerCase()))
  const labelIdx = [...new Set([...v.up.slice(0, nLabel), ...v.down.slice(0, nLabel), ...extraIdx])]

  const pCut = -Math.log10(pval)
  const maxAbsX = Math.max(...v.x.map(Math.abs), 0.1)
  const xRange: [number, number] = [-maxAbsX * 1.15, maxAbsX * 1.15]
  const COLORS: Record<number, string> = { 1: '#d62728', [-1]: '#1f77b4', 0: '#c4c4c4' }
  const traces = ([0, 1, -1] as const).map(dir => {
    const idx = v.x.map((_, i) => i).filter(i => v.sig[i] === dir)
    return {
      type: 'scatter' as const, mode: 'markers' as const,
      name: dir === 1 ? `Up in ${group1} (${v.up.length})` : dir === -1 ? `Up in ${group2} (${v.down.length})` : 'Not significant',
      x: idx.map(i => v.x[i]), y: idx.map(i => v.y[i]),
      text: idx.map(i => v.gene[i]),
      marker: { color: COLORS[dir], size: dir === 0 ? 4 : 5, opacity: dir === 0 ? 0.6 : 0.8 },
      hovertemplate: `<b>%{text}</b><br>log2FC: %{x:.3f}<br>-log10(p_adj): %{y:.2f}<extra></extra>`,
    }
  })
  const annotations = labelIdx.map((i, k) => {
    const right = v.x[i] >= 0
    return {
      x: v.x[i], y: v.y[i], text: `<i>${v.gene[i]}</i>`,
      showarrow: true, arrowhead: 0, arrowwidth: 0.8, arrowcolor: '#888',
      ax: (right ? 1 : -1) * (30 + (k % 3) * 14), ay: -18 - (k % 5) * 11,
      font: { size: 10, color: '#222' }, bgcolor: 'rgba(255,255,255,0.8)', borderpad: 1,
      xanchor: right ? 'left' : 'right',
    }
  })
  const dash = { color: '#999', width: 1, dash: 'dash' as const }
  const shapes = [
    { type: 'line', x0: -logfc, x1: -logfc, y0: 0, y1: 1, xref: 'x', yref: 'paper', line: dash },
    { type: 'line', x0: logfc,  x1: logfc,  y0: 0, y1: 1, xref: 'x', yref: 'paper', line: dash },
    { type: 'line', x0: 0, x1: 1, y0: pCut, y1: pCut, xref: 'paper', yref: 'y', line: dash },
  ]

  return (
    <div className="bg-white rounded-lg border border-slate-200 p-4 flex flex-col items-center">
      <div className="w-full flex flex-wrap items-center gap-3 mb-2">
        <h4 className="text-sm font-medium text-slate-700">Volcano Plot</h4>
        <label className="text-xs text-slate-500 flex items-center gap-1">
          Label top
          <select value={nLabel} onChange={e => setNLabel(Number(e.target.value))}
            className="border border-slate-300 rounded px-1 py-0.5 text-xs">
            {[0, 5, 10, 15, 20, 30].map(n => <option key={n} value={n}>{n}</option>)}
          </select>
          per side
        </label>
        <input value={extraRaw} onChange={e => setExtraRaw(e.target.value)}
          placeholder="Also label genes: CD3E, GZMB…"
          className="border border-slate-300 rounded px-2 py-1 text-xs w-56 focus:outline-none focus:ring-1 focus:ring-indigo-400" />
        <div className="ml-auto flex items-center gap-2">
          <button onClick={async () => {
            try { await downloadPlotGridPdf(['volcano'], 1, 950, 750, volcanoRefs, 'DGE') }
            catch (e: any) { toast.error(`PDF export failed: ${e?.message ?? e}`) }
          }}
            className="text-xs border border-slate-300 rounded px-2 py-1 text-slate-600 hover:bg-slate-50">
            ↓ Download PDF (vector)
          </button>
          <RFigureButton small build={() => buildVolcanoSpec({
            gene: v.gene, log2fc: v.x, neglog10p: v.y, sig: v.sig,
            label: labelIdx.map(i => v.gene[i]), fcCut: logfc, pCut,
            upLabel: `Up in ${group1}`, downLabel: `Up in ${group2}`,
            title: `${group1} vs ${group2}`, filename: `Volcano_${group1}_vs_${group2}`,
          })} />
        </div>
      </div>
      {missing.length > 0 && (
        <p className="w-full text-xs text-amber-600 mb-1">Not among the tested genes: {missing.join(', ')}</p>
      )}
      <Plot
        onInitialized={(_: any, gd: any) => { volcanoRefs.current['volcano'] = gd }}
        onUpdate={(_: any, gd: any) => { volcanoRefs.current['volcano'] = gd }}
        data={traces}
        layout={{
          height: 750, width: 950,
          margin: { t: 20, r: 20, b: 50, l: 70 },
          xaxis: { title: { text: 'log2 fold change' }, range: xRange, zeroline: false },
          yaxis: { title: { text: '-log10 adjusted p' }, zeroline: false, rangemode: 'tozero' },
          annotations, shapes: shapes as any,
          paper_bgcolor: 'transparent', plot_bgcolor: 'transparent',
          font: { size: 11 },
          legend: { orientation: 'h', x: 0.5, xanchor: 'center', y: 1.04, yanchor: 'bottom' },
        }}
        config={{ displayModeBar: false }}
      />
      <p className="text-xs text-slate-400 mt-1">
        All {v.gene.length.toLocaleString()} tested genes. Dashed lines: p_adj = {pval}, |log2FC| = {logfc}.
        Labels: the most significant genes on each side, plus any you add.
        {v.nCapped > 0 && ` ${v.nCapped} gene${v.nCapped > 1 ? 's' : ''} with p_adj = 0 drawn at the smallest non-zero p_adj.`}
      </p>
    </div>
  )
}

// One cluster's DE-gene table, followed by Feature Plot / Violin Plot / Box Plot tabs
// for that cluster's top 9 upregulated markers (mode === 'clusters' only).
function DgeClusterResultPanel({ cl, results, mode, search, setSearch, sortCol, sortDir, setSortCol, setSortDir,
  downloadCSV, meta, assay, slot, colorBy, reduction, sessionId }: any) {
  const [subTab, setSubTab] = useState<'feature' | 'violin' | 'box'>('feature')

  const COLS = [
    { key: 'gene',        label: 'Gene',       numeric: false },
    { key: 'p_val',       label: 'p_val',      numeric: true  },
    { key: 'p_val_adj',   label: 'p_val_adj',  numeric: true  },
    { key: 'avg_log2FC',     label: 'avg_log2FC',     numeric: true  },
    { key: 'abs_avg_log2FC', label: '|avg_log2FC|',   numeric: true  },
    { key: 'pct.1',          label: 'pct.1',          numeric: true  },
    { key: 'pct.2',          label: 'pct.2',          numeric: true  },
  ]

  function toggleSort(col: string) {
    if (sortCol === col) setSortDir((d: 1 | -1) => (d === 1 ? -1 : 1))
    else { setSortCol(col); setSortDir(-1) }
  }

  const clRows = results
    .filter((r: any) => r.cluster === cl)
    .filter((r: any) => !search || String(r.gene).toLowerCase().includes(search.toLowerCase()))
    .sort((a: any, b: any) => {
      const av = COLS.find(c => c.key === sortCol)?.numeric ? Number(a[sortCol]) : String(a[sortCol])
      const bv = COLS.find(c => c.key === sortCol)?.numeric ? Number(b[sortCol]) : String(b[sortCol])
      return av < bv ? sortDir : av > bv ? -sortDir : 0
    })

  const SortIcon = ({ col }: { col: string }) => (
    <span className="ml-1 text-slate-400">
      {sortCol === col ? (sortDir === -1 ? '▼' : '▲') : '⇅'}
    </span>
  )

  const topGenes = useMemo(() => [...results]
    .filter((r: any) => r.cluster === cl && Number(r.avg_log2FC) > 0)
    .sort((a: any, b: any) => Number(b.avg_log2FC) - Number(a.avg_log2FC))
    .slice(0, 9)
    .map((r: any) => String(r.gene)), [results, cl])

  return (
    <div>
      <div className="flex items-center justify-between px-4 py-2 border-b bg-slate-50 gap-3">
        <input
          value={search}
          onChange={e => setSearch(e.target.value)}
          placeholder="Search gene…"
          className="border border-slate-300 rounded px-2 py-1 text-xs w-40 focus:outline-none focus:ring-1 focus:ring-indigo-400"
        />
        <span className="text-xs text-slate-500">{clRows.length} DEGs</span>
        <button onClick={() => downloadCSV(clRows, `dge_cluster_${cl}.csv`)}
          className="text-xs text-indigo-500 hover:underline ml-auto">⬇ CSV</button>
      </div>
      <div className="overflow-auto max-h-[55vh]">
        <table className="w-full text-xs">
          <thead className="bg-slate-50 border-b sticky top-0">
            <tr>
              {COLS.map(c => (
                <th key={c.key}
                  onClick={() => toggleSort(c.key)}
                  className="text-left px-3 py-2 font-medium cursor-pointer hover:bg-slate-100 select-none whitespace-nowrap">
                  {c.label}<SortIcon col={c.key} />
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y">
            {clRows.map((r: any, i: number) => (
              <tr key={i} className="hover:bg-slate-50">
                <td className="px-3 py-1.5 font-semibold">{String(r.gene)}</td>
                <td className="px-3 py-1.5 text-slate-500 font-mono">{Number(r.p_val).toExponential(2)}</td>
                <td className="px-3 py-1.5 text-slate-500 font-mono">{Number(r.p_val_adj).toExponential(2)}</td>
                <td className={`px-3 py-1.5 font-mono font-medium ${Number(r.avg_log2FC) > 0 ? 'text-green-600' : 'text-red-500'}`}>
                  {Number(r.avg_log2FC) > 0 ? '+' : ''}{Number(r.avg_log2FC).toFixed(3)}
                </td>
                <td className="px-3 py-1.5 font-mono text-slate-600">{Math.abs(Number(r.avg_log2FC)).toFixed(3)}</td>
                <td className="px-3 py-1.5 text-slate-500">{Number(r['pct.1']).toFixed(2)}</td>
                <td className="px-3 py-1.5 text-slate-500">{Number(r['pct.2']).toFixed(2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {mode === 'clusters' && (
        <div className="border-t border-slate-200">
          <div className="flex border-b border-slate-200 bg-slate-50">
            {([
              ['feature', 'Feature Plot'],
              ['violin', 'Violin Plot'],
              ['box', 'Box Plot'],
            ] as const).map(([key, label]) => (
              <button key={key} onClick={() => setSubTab(key)}
                className={`px-4 py-2 text-xs font-medium whitespace-nowrap border-b-2 transition-colors
                  ${subTab === key
                    ? 'border-indigo-600 text-indigo-600 bg-white'
                    : 'border-transparent text-slate-500 hover:text-slate-700 hover:bg-white'}`}>
                {label}
              </button>
            ))}
          </div>
          {topGenes.length === 0 ? (
            <p className="px-4 py-3 text-xs text-slate-400 italic">
              No upregulated genes (avg_log2FC &gt; 0) pass the current filters for this cluster.
            </p>
          ) : (
            <>
              {subTab === 'feature' && (
                <DgeFeaturePlotPanel meta={meta} reduction={reduction} assay={assay} slot={slot}
                  sessionId={sessionId} genes={topGenes} />
              )}
              {subTab === 'violin' && (
                <DgeDistributionPlotPanel meta={meta} assay={assay} slot={slot} colorBy={colorBy}
                  sessionId={sessionId} genes={topGenes} plotType="violin" />
              )}
              {subTab === 'box' && (
                <DgeDistributionPlotPanel meta={meta} assay={assay} slot={slot} colorBy={colorBy}
                  sessionId={sessionId} genes={topGenes} plotType="box" />
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}

// ── Sub-cluster ────────────────────────────────────────────────────────────────
// Re-uses the sidebar's global "Colour by" + "Subset clusters" controls as the
// group-by column and the cluster selection to subset — the same two controls
// UMAPTab already reads to decide what's shown, so picking clusters there and
// switching to this tab is the whole "choose a cluster name, choose clusters"
// workflow, with no separate selector duplicating that UI.
// Reduction names the Seurat pipeline's S8 step gives each integration method.
const INTEGRATION_REDUCTIONS: Record<'cca' | 'rpca' | 'harmony', string> = {
  cca: 'integrated.cca', rpca: 'integrated.rpca', harmony: 'harmony',
}
const INTEGRATION_LABELS: Record<SubclusterIntegration, string> = {
  none: 'None', cca: 'CCA', rpca: 'RPCA', harmony: 'Harmony', all: 'CCA + RPCA + Harmony',
}

function SubclusterTab({ meta, sessionId, colorBy, selectedClusters, onChanged }: any) {
  const [useSctransform,    setUseSctransform]    = useState(false)
  const [varsToRegress,     setVarsToRegress]     = useState('percent.mt')
  const [numPCA,            setNumPCA]            = useState(30)
  const [numPcsUmap,        setNumPcsUmap]        = useState(30)
  const [numPcsCluster,     setNumPcsCluster]     = useState(30)
  const [clusterResolution, setClusterResolution] = useState(0.5)
  const [rmTCR, setRmTCR] = useState(true)
  const [rmBCR, setRmBCR] = useState(true)

  // Integrated parent objects (pipeline S8 reductions) must be re-integrated after
  // subsetting, or the new UMAP/clusters are unintegrated. Default to what the
  // object carries — all three (as the pipeline produces) -> "all", otherwise the
  // first one found; the user can override or turn it off.
  const detectedIntegrations = useMemo(() => (
    (Object.entries(INTEGRATION_REDUCTIONS) as [SubclusterIntegration, string][])
      .filter(([, red]) => red in (meta.reductions ?? {}))
      .map(([m]) => m)
  ), [meta])
  const allDetected = detectedIntegrations.length === 3
  const [integration, setIntegration] = useState<SubclusterIntegration>(allDetected ? 'all' : (detectedIntegrations[0] ?? 'none'))
  const metaColumns = Object.keys(meta.metadata ?? {})
  const [batchCol, setBatchCol] = useState<string>(metaColumns.includes('name') ? 'name' : (metaColumns[0] ?? 'name'))

  const [result,   setResult]   = useState<SubclusterResult | null>(null)
  const [loading,  setLoading]  = useState(false)
  const [log,      setLog]      = useState('')
  const [taskId,   setTaskId]   = useState<string | null>(null)
  const [runLog,     setRunLog]     = useState('')
  const [runFailed,  setRunFailed]  = useState(false)
  const [elapsedSec, setElapsedSec] = useState(0)
  const pollRef    = useRef<ReturnType<typeof setInterval> | null>(null)
  const elapsedRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const runLogRef  = useRef<HTMLPreElement>(null)

  const [cacheList, setCacheList] = useState<SubclusterCacheEntry[]>(meta.subcluster_cache ?? [])
  const [showCache, setShowCache] = useState(true)
  const [loadedCacheKey, setLoadedCacheKey] = useState<string | null>(null)
  const [deletingKey,    setDeletingKey]    = useState<string | null>(null)

  const queryClient = useQueryClient()
  const { data: presets = [] } = useQuery({ queryKey: ['explore-presets'], queryFn: listPresets })
  const [showSavePreset, setShowSavePreset] = useState(false)
  const [presetProject,  setPresetProject]  = useState('')
  const [presetName,     setPresetName]     = useState('')
  const [savingPreset,   setSavingPreset]   = useState(false)

  // Rendered through the same UMAPTab used by the main UMAP tab (centroid labels,
  // PDF export, panel sizing all come for free) by wrapping the result in a
  // minimal SeuratMeta-shaped object — reductions/cells/metadata are the only
  // fields UMAPTab actually reads.
  const subclusterMeta = useMemo(() => (
    result ? { reductions: result.reductions, cells: result.cells, metadata: result.metadata } : null
  ), [result])
  // With "all" integrations the result has one UMAP + cluster column per method
  // (integrated_cca_UMAP / integrated_cca.cluster.<res>, ...) instead of a single
  // umap / seurat_clusters, so the preview lets the user pick which to show.
  const previewReductions = useMemo(() => (
    Object.keys(result?.reductions ?? {}).filter(r => /umap/i.test(r))
  ), [result])
  const previewColorCols = useMemo(() => (
    Object.keys(result?.metadata ?? {}).filter(c => c === 'seurat_clusters' || /\.cluster\./.test(c))
  ), [result])
  const [previewReduction, setPreviewReduction] = useState('')
  const [previewColorBy,   setPreviewColorBy]   = useState('')
  // The new clusters for a UMAP, e.g. harmony_UMAP -> harmony.cluster.0.5. (The subset
  // also carries the parent's old cluster columns, so don't just take the first one.)
  function clustersFor(red: string) {
    if (red === 'umap' && previewColorCols.includes('seurat_clusters')) return 'seurat_clusters'
    const tag = red.replace(/_UMAP$/, '')
    return previewColorCols.find(c => c.startsWith(tag + '.cluster.'))
  }
  useEffect(() => {
    const red = previewReductions.includes('umap') ? 'umap'
      : (previewReductions.find(r => r.startsWith('integrated_cca')) ?? previewReductions[0] ?? '')
    setPreviewReduction(red)
    setPreviewColorBy(clustersFor(red) ?? previewColorCols[0] ?? '')
  }, [previewReductions, previewColorCols])
  function pickPreviewReduction(red: string) {
    setPreviewReduction(red)
    const match = clustersFor(red)
    if (match) setPreviewColorBy(match)
  }
  const subclusterColorBy = previewColorBy || (Object.keys(result?.metadata ?? {})[0] ?? '')
  const subclusterClusterVals = useMemo(() => (
    result ? [...new Set(result.metadata[subclusterColorBy] ?? [])] : []
  ), [result, subclusterColorBy])

  async function refreshCacheList() {
    try { setCacheList(await listSubclusterCache(sessionId)) } catch { /* non-fatal */ }
  }

  useEffect(() => {
    if (!taskId) { if (elapsedRef.current) clearInterval(elapsedRef.current); return }
    setElapsedSec(0)
    elapsedRef.current = setInterval(() => setElapsedSec(s => s + 1), 1000)
    return () => { if (elapsedRef.current) clearInterval(elapsedRef.current) }
  }, [taskId])

  useEffect(() => {
    if (!taskId) return
    pollRef.current = setInterval(async () => {
      try {
        const res = await getSubclusterStatus(taskId)
        if (res.status === 'running') {
          if (res.log) {
            setRunLog(res.log)
            setTimeout(() => { if (runLogRef.current) runLogRef.current.scrollTop = runLogRef.current.scrollHeight }, 50)
          }
        } else if (res.status === 'done') {
          clearInterval(pollRef.current!)
          setTaskId(null)
          setResult(res)
          setLoadedCacheKey(res.cache_key ?? null)
          setLog(`Done — ${res.n_cells_before.toLocaleString()} → ${res.n_cells_after.toLocaleString()} cells (${res.species} detected).`)
          setLoading(false)
          refreshCacheList()
          onChanged?.()
        } else if (res.status === 'error') {
          clearInterval(pollRef.current!)
          setTaskId(null)
          if (res.log) setRunLog(res.log)
          setRunFailed(true)
          setLog('Error: ' + res.error)
          setLoading(false)
        } else if (res.status === 'cancelled') {
          clearInterval(pollRef.current!)
          setTaskId(null)
          setLoading(false)
        }
      } catch { /* transient poll failure — try again next tick */ }
    }, 3000)
    return () => { if (pollRef.current) clearInterval(pollRef.current) }
  }, [taskId])

  async function runAnalysis() {
    setLoading(true); setLog('Running…'); setRunLog(''); setRunFailed(false); setResult(null); setLoadedCacheKey(null); setTaskId(null); setShowSavePreset(false)
    try {
      const res = await startSubcluster({
        session_id: sessionId, group_by: colorBy, clusters: selectedClusters.join(','),
        use_sctransform: useSctransform, vars_to_regress: varsToRegress,
        num_pca: numPCA, num_pcs_umap: numPcsUmap, num_pcs_cluster: numPcsCluster,
        cluster_resolution: clusterResolution, rm_tcr: rmTCR, rm_bcr: rmBCR,
        integration, batch_col: batchCol,
      })
      if (res.cached) {
        setResult(res)
        setLoadedCacheKey(res.cache_key ?? null)
        setLog(`Loaded from cache — ${res.n_cells_before.toLocaleString()} → ${res.n_cells_after.toLocaleString()} cells (${res.species} detected).`)
        refreshCacheList()
        onChanged?.()
        setLoading(false)
      } else {
        setTaskId(res.task_id)
        setLog('Running…')
      }
    } catch (e: any) { setLog('Error: ' + (e.response?.data?.detail || e.message)); setLoading(false) }
  }

  async function cancelAnalysis() {
    if (!taskId) return
    try { await cancelSubcluster(taskId) } catch { /* best-effort */ }
    if (pollRef.current) clearInterval(pollRef.current)
    setTaskId(null)
    setLoading(false)
    setLog(prev => prev + '\n[Cancelled by user]')
  }

  async function loadCachedEntry(entry: SubclusterCacheEntry) {
    setLoading(true); setLog('Loading cached result…'); setResult(null); setLoadedCacheKey(null); setShowSavePreset(false)
    try {
      const cached = await loadSubclusterCacheEntry(sessionId, entry.cache_key)
      setUseSctransform(cached.use_sctransform)
      setVarsToRegress(cached.vars_to_regress)
      setNumPCA(cached.num_pca); setNumPcsUmap(cached.num_pcs_umap); setNumPcsCluster(cached.num_pcs_cluster)
      setClusterResolution(cached.cluster_resolution)
      setRmTCR(cached.rm_tcr); setRmBCR(cached.rm_bcr)
      setIntegration(cached.integration ?? 'none')
      if (cached.batch_col) setBatchCol(cached.batch_col)
      setResult(cached.result)
      setLoadedCacheKey(cached.cache_key)
      setLog(`Loaded from cache (run at ${new Date(cached.created_at).toLocaleString()}) — ${cached.result.n_cells_before.toLocaleString()} → ${cached.result.n_cells_after.toLocaleString()} cells.`)
    } catch (e: any) { setLog('Error: ' + (e.response?.data?.detail || e.message)) }
    finally { setLoading(false) }
  }

  function openSavePreset() {
    // Default into the project the parent object came from, named after the
    // parent plus the clusters that were kept, e.g. "pbmc_sub_Tcells_NK".
    const base = meta.preset_name || 'subcluster'
    const tag  = selectedClusters.join('_').replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 60)
    setPresetProject(prev => prev || meta.preset_project || presets[0]?.project || '')
    setPresetName(`${base}_sub${tag ? '_' + tag : ''}`)
    setShowSavePreset(true)
  }

  async function savePreset() {
    if (!result?.cache_key) return
    const project = presetProject.trim(), name = presetName.trim()
    if (!project || !name) { toast.error('Please enter both a project and a preset name'); return }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(project) || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
      toast.error("Names may only contain letters, digits, '.', '_' and '-'"); return
    }
    setSavingPreset(true)
    try {
      const saved = await saveSubclusterAsPreset(sessionId, result.cache_key, project, name)
      toast.success(`Saved as preset ${saved.project}/${saved.filename}`)
      setShowSavePreset(false)
      queryClient.invalidateQueries({ queryKey: ['explore-presets'] })
    } catch (e: any) { toast.error(e.response?.data?.detail || 'Failed to save preset') }
    finally { setSavingPreset(false) }
  }

  async function deleteCachedEntry(entry: SubclusterCacheEntry) {
    if (!window.confirm(`Delete cached sub-clustering result "${entry.source_label}"? This can't be undone — re-running the same settings will recompute it.`)) return
    setDeletingKey(entry.cache_key)
    try {
      await deleteSubclusterCacheEntry(sessionId, entry.cache_key)
      setCacheList(prev => prev.filter(e => e.cache_key !== entry.cache_key))
      if (loadedCacheKey === entry.cache_key) setLoadedCacheKey(null)
      onChanged?.()
    } catch (e: any) { toast.error(e.response?.data?.detail || 'Failed to delete cached result') }
    finally { setDeletingKey(null) }
  }

  return (
    <div className="p-4 space-y-4">
      <div className="bg-slate-50 rounded-lg p-4 space-y-3">
        <p className="text-sm text-slate-600">
          Subsets the <b>{selectedClusters.length}</b> selected value{selectedClusters.length === 1 ? '' : 's'} of{' '}
          <b>{colorBy}</b> (set in the sidebar's "Subset clusters" list) and re-runs normalisation, PCA, UMAP, and
          clustering on just those cells.
          {integration !== 'none' && <> The subset is re-integrated with <b>{INTEGRATION_LABELS[integration]}</b> over{' '}
            <b>{batchCol}</b> before UMAP and clustering.</>}
        </p>
        {detectedIntegrations.length > 0 && integration === 'none' && (
          <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-1">
            This object is integrated ({detectedIntegrations.map(m => INTEGRATION_LABELS[m]).join(', ')}). Without
            re-integration, the sub-cluster UMAP and clusters will not be batch-corrected.
          </p>
        )}
        {selectedClusters.length > 0 && (
          <p className="text-xs text-slate-500 font-mono">{selectedClusters.join(', ')}</p>
        )}
        <div className="flex flex-wrap gap-4 items-end">
          <div>
            <label className="text-xs text-slate-500 block mb-1">Normalisation</label>
            <select value={useSctransform ? 'sct' : 'log'} onChange={e => setUseSctransform(e.target.value === 'sct')}
              className="border border-slate-300 rounded px-2 py-1 text-sm">
              <option value="log">LogNormalize</option>
              <option value="sct">SCTransform</option>
            </select>
          </div>
          <div>
            <label className="text-xs text-slate-500 block mb-1">Integration</label>
            <select value={integration} onChange={e => setIntegration(e.target.value as SubclusterIntegration)}
              className="border border-slate-300 rounded px-2 py-1 text-sm">
              <option value="none">None</option>
              {(['cca', 'rpca', 'harmony'] as SubclusterIntegration[]).map(m => (
                <option key={m} value={m}>
                  {INTEGRATION_LABELS[m]}{detectedIntegrations.includes(m) ? ' (detected)' : ''}
                </option>
              ))}
              <option value="all">{INTEGRATION_LABELS.all}{allDetected ? ' (detected)' : ''}</option>
            </select>
          </div>
          {integration !== 'none' && (
            <div>
              <label className="text-xs text-slate-500 block mb-1">Sample column</label>
              <select value={batchCol} onChange={e => setBatchCol(e.target.value)}
                className="border border-slate-300 rounded px-2 py-1 text-sm max-w-[10rem]">
                {metaColumns.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>
          )}
          <div>
            <label className="text-xs text-slate-500 block mb-1">Vars to regress (CSV)</label>
            <input value={varsToRegress} onChange={e => setVarsToRegress(e.target.value)}
              className="border border-slate-300 rounded px-2 py-1 text-sm w-36" />
          </div>
          <div>
            <label className="text-xs text-slate-500 block mb-1">PCs</label>
            <input type="number" value={numPCA} min={2} onChange={e => setNumPCA(Number(e.target.value))}
              className="border border-slate-300 rounded px-2 py-1 text-sm w-20" />
          </div>
          <div>
            <label className="text-xs text-slate-500 block mb-1">PCs in UMAP</label>
            <input type="number" value={numPcsUmap} min={2} onChange={e => setNumPcsUmap(Number(e.target.value))}
              className="border border-slate-300 rounded px-2 py-1 text-sm w-20" />
          </div>
          <div>
            <label className="text-xs text-slate-500 block mb-1">PCs in clustering</label>
            <input type="number" value={numPcsCluster} min={2} onChange={e => setNumPcsCluster(Number(e.target.value))}
              className="border border-slate-300 rounded px-2 py-1 text-sm w-20" />
          </div>
          <div>
            <label className="text-xs text-slate-500 block mb-1">Cluster resolution</label>
            <input type="number" value={clusterResolution} step={0.1} min={0} onChange={e => setClusterResolution(Number(e.target.value))}
              className="border border-slate-300 rounded px-2 py-1 text-sm w-20" />
          </div>
          <div className="flex gap-4 items-center text-sm">
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={rmTCR} onChange={e => setRmTCR(e.target.checked)} />
              <span>Remove TCR genes</span>
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={rmBCR} onChange={e => setRmBCR(e.target.checked)} />
              <span>Remove BCR/Ig genes</span>
            </label>
          </div>
          <button onClick={runAnalysis} disabled={loading || selectedClusters.length === 0}
            className="bg-indigo-600 hover:bg-indigo-700 text-white px-4 py-2 rounded text-sm disabled:opacity-50">
            {taskId ? `Running… ${elapsedSec}s` : loading ? 'Running…' : 'Run sub-clustering'}
          </button>
          {taskId && (
            <button onClick={cancelAnalysis}
              className="px-4 py-2 border border-red-300 text-red-600 text-sm font-medium rounded hover:bg-red-50 transition-colors">
              Cancel
            </button>
          )}
          {result && (
            <button onClick={() => { setResult(null); setLog(''); setRunLog('') }}
              className="text-sm text-slate-400 hover:text-red-500 border border-slate-200 hover:border-red-300 px-3 py-2 rounded transition-colors">
              Clear
            </button>
          )}
        </div>
        {(taskId || (runFailed && runLog)) && (
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-slate-600">R log</span>
              {taskId
                ? <span className="text-xs text-amber-600 animate-pulse">● running… {elapsedSec}s elapsed</span>
                : <span className="text-xs text-red-600">✗ error</span>}
            </div>
            <pre ref={runLogRef}
              className="text-xs font-mono bg-slate-900 text-slate-100 rounded-lg p-3 overflow-auto max-h-48 whitespace-pre-wrap leading-relaxed">
              {runLog || '(waiting for output…)'}
            </pre>
          </div>
        )}
        {!taskId && log && <p className="text-xs text-slate-500 font-mono">{log}</p>}
      </div>

      {result && (
        <div className="bg-white rounded-lg border border-slate-200 p-4 space-y-3">
          <div className="flex items-center justify-between">
            <p className="text-sm text-slate-600">
              <b>{result.n_cells_before.toLocaleString()}</b> → <b>{result.n_cells_after.toLocaleString()}</b> cells
              · {result.species} detected
              · {result.integration && result.integration !== 'none'
                  ? <>re-integrated with {INTEGRATION_LABELS[result.integration]} over {result.batch_col}</>
                  : 'not integrated'}
              · TCR excluded: {result.excluded_tcr.length}, BCR/Ig excluded: {result.excluded_bcr.length}
            </p>
            {result.cache_key && (
              <div className="flex gap-2">
                <button onClick={() => showSavePreset ? setShowSavePreset(false) : openSavePreset()}
                  className="px-3 py-1.5 text-xs border border-indigo-300 rounded hover:bg-indigo-50 text-indigo-600">
                  Save as preset
                </button>
                <button onClick={() => downloadSubclusterRds(sessionId, result.cache_key!)}
                  className="px-3 py-1.5 text-xs border border-slate-300 rounded hover:bg-slate-100 text-slate-600">
                  ↓ Download .rds
                </button>
              </div>
            )}
          </div>
          {showSavePreset && result.cache_key && (
            <div className="bg-slate-50 rounded-lg p-3 flex flex-wrap gap-3 items-end">
              <div>
                <label className="text-xs text-slate-500 block mb-1">Project</label>
                <input value={presetProject} onChange={e => setPresetProject(e.target.value)}
                  list="subcluster-preset-projects" placeholder="project"
                  className="border border-slate-300 rounded px-2 py-1 text-sm w-48" />
                <datalist id="subcluster-preset-projects">
                  {presets.map(p => <option key={p.project} value={p.project} />)}
                </datalist>
              </div>
              <div>
                <label className="text-xs text-slate-500 block mb-1">Preset name</label>
                <input value={presetName} onChange={e => setPresetName(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') savePreset() }}
                  placeholder="name" className="border border-slate-300 rounded px-2 py-1 text-sm w-64" />
              </div>
              <button onClick={savePreset} disabled={savingPreset}
                className="bg-indigo-600 hover:bg-indigo-700 text-white px-3 py-1.5 rounded text-sm disabled:opacity-50">
                {savingPreset ? 'Saving…' : 'Save'}
              </button>
              <button onClick={() => setShowSavePreset(false)}
                className="text-sm text-slate-400 hover:text-slate-600 px-2 py-1.5">
                Cancel
              </button>
              <p className="w-full text-xs text-slate-400">
                Saved as <code>{presetProject || '<project>'}/{(presetName || '<name>').replace(/\.rds$/i, '')}.rds</code> in
                the preset library, so it can be loaded from the Explore start page.
              </p>
            </div>
          )}
          {subclusterMeta && (
            <>
              {(previewReductions.length > 1 || previewColorCols.length > 1) && (
                <div className="flex flex-wrap gap-4 items-end">
                  <div>
                    <label className="text-xs text-slate-500 block mb-1">UMAP</label>
                    <select value={previewReduction} onChange={e => pickPreviewReduction(e.target.value)}
                      className="border border-slate-300 rounded px-2 py-1 text-sm">
                      {previewReductions.map(r => <option key={r} value={r}>{r}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="text-xs text-slate-500 block mb-1">Colour by</label>
                    <select value={previewColorBy} onChange={e => setPreviewColorBy(e.target.value)}
                      className="border border-slate-300 rounded px-2 py-1 text-sm">
                      {previewColorCols.map(c => <option key={c} value={c}>{c}</option>)}
                    </select>
                  </div>
                </div>
              )}
              {previewReduction && (
                <UMAPTabMemo meta={subclusterMeta} reduction={previewReduction} colorBy={subclusterColorBy}
                  splitBy="" selectedClusters={subclusterClusterVals} />
              )}
            </>
          )}
        </div>
      )}

      <div className="bg-white rounded-lg border border-slate-200 overflow-hidden">
        <button onClick={() => setShowCache(v => !v)}
          className="w-full flex items-center justify-between px-4 py-3 text-sm font-medium text-slate-700 hover:bg-slate-50">
          <span>Cached results{cacheList.length > 0 ? ` (${cacheList.length})` : ''}</span>
          <span className="text-slate-400">{showCache ? '▲' : '▼'}</span>
        </button>
        {showCache && (
          <div className="border-t border-slate-200">
            {cacheList.length === 0 ? (
              <p className="px-4 py-3 text-xs text-slate-400 italic">
                No cached sub-clustering runs yet for this data — run the analysis above to create one.
              </p>
            ) : (
              <div className="divide-y divide-slate-100">
                {cacheList.map(entry => (
                  <div key={entry.cache_key}
                    className={`flex flex-wrap items-center gap-x-4 gap-y-1.5 px-4 py-2.5 text-xs ${loadedCacheKey === entry.cache_key ? 'bg-indigo-50' : ''}`}>
                    <span className="font-medium text-slate-700 truncate max-w-[220px]" title={entry.source_label}>
                      {entry.source_label}
                    </span>
                    <span className="text-slate-500">
                      <b>{entry.group_by}</b>: {entry.clusters.join(', ')}
                    </span>
                    <span className="text-slate-500">{entry.use_sctransform ? 'SCTransform' : 'LogNormalize'}</span>
                    {entry.integration && entry.integration !== 'none' && (
                      <span className="px-1.5 py-0.5 bg-emerald-100 text-emerald-700 rounded-full">
                        {INTEGRATION_LABELS[entry.integration]} ({entry.batch_col})
                      </span>
                    )}
                    <span className="text-slate-500">res {entry.cluster_resolution}</span>
                    {entry.rm_tcr && <span className="px-1.5 py-0.5 bg-purple-100 text-purple-700 rounded-full">TCR removed</span>}
                    {entry.rm_bcr && <span className="px-1.5 py-0.5 bg-blue-100 text-blue-700 rounded-full">BCR removed</span>}
                    <span className="text-slate-500">{entry.n_cells_before.toLocaleString()} → {entry.n_cells_after.toLocaleString()} cells</span>
                    <span className="text-slate-400">({entry.species})</span>
                    <span className="text-slate-400">{new Date(entry.created_at).toLocaleString()}</span>
                    <button onClick={() => loadCachedEntry(entry)} disabled={loading || deletingKey === entry.cache_key}
                      className="ml-auto text-indigo-600 hover:underline font-medium disabled:opacity-50">
                      {loadedCacheKey === entry.cache_key ? 'Loaded' : 'Load'}
                    </button>
                    <button onClick={() => downloadSubclusterRds(sessionId, entry.cache_key)}
                      className="text-indigo-600 hover:underline font-medium">
                      Download
                    </button>
                    <button onClick={() => deleteCachedEntry(entry)} disabled={loading || deletingKey === entry.cache_key}
                      className="text-slate-400 hover:text-red-500 font-medium disabled:opacity-50">
                      {deletingKey === entry.cache_key ? 'Deleting…' : 'Delete'}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
const SubclusterTabMemo = memo(SubclusterTab)

// ── Re-cluster ─────────────────────────────────────────────────────────────────
// Re-runs FindClusters at a new resolution on the whole object (reusing its SNN
// graph) and adds the result as a new metadata column — merged into the session's
// metadata via onColumnAdded so every other tab can colour/group by it, and
// optionally written back into the preset .rds itself.
function ReclusterTab({ meta, sessionId, reduction, onColumnAdded }: any) {
  const [resolution, setResolution] = useState(0.8)
  const [algorithm,  setAlgorithm]  = useState(1)
  const [graphFrom,  setGraphFrom]  = useState('')   // '' = reuse the stored SNN graph
  const [numPcs,     setNumPcs]     = useState(30)
  // 2-D embeddings can't sensibly feed FindNeighbors — offer only PCA/integration reductions.
  const graphReductions = useMemo(() => (
    Object.keys(meta.reductions).filter(r => !/umap|tsne/i.test(r))
  ), [meta])
  // Follows the resolution until the user types their own name.
  const [customColumn, setCustomColumn] = useState<string | null>(null)
  const columnName = customColumn ?? `recluster_res.${resolution}`
  const [saveToOriginal, setSaveToOriginal] = useState(false)
  const isPreset = !!meta.preset_project

  const [result,     setResult]     = useState<ReclusterResult | null>(null)
  const [loading,    setLoading]    = useState(false)
  const [log,        setLog]        = useState('')
  const [taskId,     setTaskId]     = useState<string | null>(null)
  const [runLog,     setRunLog]     = useState('')
  const [runFailed,  setRunFailed]  = useState(false)
  const [elapsedSec, setElapsedSec] = useState(0)
  const pollRef    = useRef<ReturnType<typeof setInterval> | null>(null)
  const elapsedRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const runLogRef  = useRef<HTMLPreElement>(null)

  const queryClient = useQueryClient()

  const columnExists = columnName in meta.metadata
  const previewVals = useMemo(() => (
    result && meta.metadata[result.column] ? [...new Set(meta.metadata[result.column] as string[])] : []
  ), [result, meta])

  useEffect(() => {
    if (!taskId) { if (elapsedRef.current) clearInterval(elapsedRef.current); return }
    setElapsedSec(0)
    elapsedRef.current = setInterval(() => setElapsedSec(s => s + 1), 1000)
    return () => { if (elapsedRef.current) clearInterval(elapsedRef.current) }
  }, [taskId])

  useEffect(() => {
    if (!taskId) return
    pollRef.current = setInterval(async () => {
      try {
        const res = await getReclusterStatus(taskId)
        if (res.status === 'running') {
          if (res.log) {
            setRunLog(res.log)
            setTimeout(() => { if (runLogRef.current) runLogRef.current.scrollTop = runLogRef.current.scrollHeight }, 50)
          }
        } else if (res.status === 'done') {
          clearInterval(pollRef.current!)
          setTaskId(null)
          // Re-align to the session's cell order rather than trusting R's order.
          const byCell = new Map(res.cells.map((c, i) => [c, res.values[i]]))
          onColumnAdded?.(res.column, (meta.cells as string[]).map(c => byCell.get(c) ?? 'NA'))
          setResult(res)
          setCustomColumn(null)
          setLog(`Done — ${res.n_clusters} clusters at resolution ${res.resolution}`
            + (res.built_graph ? ` on a graph rebuilt from "${res.reduction}"` : ` on the stored graph "${res.graph}"`)
            + (res.saved ? `. Saved into ${meta.preset_project}/${meta.preset_name}.rds.` : '. Added to this session only.'))
          if (res.saved) queryClient.invalidateQueries({ queryKey: ['explore-presets'] })
          setLoading(false)
        } else if (res.status === 'error') {
          clearInterval(pollRef.current!)
          setTaskId(null)
          if (res.log) setRunLog(res.log)
          setRunFailed(true)
          setLog('Error: ' + res.error)
          setLoading(false)
        } else if (res.status === 'cancelled') {
          clearInterval(pollRef.current!)
          setTaskId(null)
          setLoading(false)
        }
      } catch { /* transient poll failure — try again next tick */ }
    }, 3000)
    return () => { if (pollRef.current) clearInterval(pollRef.current) }
  }, [taskId])

  async function runAnalysis() {
    if (!/^[A-Za-z][A-Za-z0-9._-]*$/.test(columnName)) {
      toast.error("Column name must start with a letter and contain only letters, digits, '.', '_' and '-'"); return
    }
    if (columnExists) { toast.error(`Column "${columnName}" already exists — pick a different name`); return }
    if (saveToOriginal && !window.confirm(
      `This will add the column "${columnName}" to the preset file ${meta.preset_project}/${meta.preset_name}.rds ` +
      `on the server, so everyone who loads this preset will see it. Continue?`)) return
    setLoading(true); setLog('Running…'); setRunLog(''); setRunFailed(false); setResult(null); setTaskId(null)
    try {
      const res = await startRecluster({
        session_id: sessionId, cluster_resolution: resolution, algorithm, reduction: graphFrom, num_pcs: numPcs,
        column_name: columnName, save_to_original: saveToOriginal,
      })
      setTaskId(res.task_id)
    } catch (e: any) { setLog('Error: ' + (e.response?.data?.detail || e.message)); setLoading(false) }
  }

  async function cancelAnalysis() {
    if (!taskId) return
    try { await cancelRecluster(taskId) } catch { /* best-effort */ }
    if (pollRef.current) clearInterval(pollRef.current)
    setTaskId(null)
    setLoading(false)
    setLog(prev => prev + '\n[Cancelled by user]')
  }

  return (
    <div className="p-4 space-y-4">
      <div className="bg-slate-50 rounded-lg p-4 space-y-3">
        <p className="text-sm text-slate-600">
          Re-runs clustering on <b>all {meta.cells.length.toLocaleString()}</b> cells at a new resolution and adds the
          result as a new metadata column. Existing columns (including <code>seurat_clusters</code>) are left unchanged.
          On integrated objects from the Seurat pipeline the stored graph is the Harmony one — pick
          "Rebuild from integrated.cca / integrated.rpca" to cluster on those instead.
        </p>
        <div className="flex flex-wrap gap-4 items-end">
          <div>
            <label className="text-xs text-slate-500 block mb-1"
              title="Granularity of the clustering: higher = more, smaller clusters; lower = fewer, broader clusters. Typical range 0.2–1.5; Seurat's default is 0.8.">
              Cluster resolution
            </label>
            <input type="number" value={resolution} step={0.1} min={0.01} onChange={e => setResolution(Number(e.target.value))}
              className="border border-slate-300 rounded px-2 py-1 text-sm w-20" />
          </div>
          <div>
            <label className="text-xs text-slate-500 block mb-1">Algorithm</label>
            <select value={algorithm} onChange={e => setAlgorithm(Number(e.target.value))}
              className="border border-slate-300 rounded px-2 py-1 text-sm">
              <option value={1}>Louvain (Seurat default)</option>
              <option value={2}>Louvain (multilevel refinement)</option>
              <option value={3}>SLM</option>
            </select>
          </div>
          <div>
            <label className="text-xs text-slate-500 block mb-1">Neighbour graph</label>
            <select value={graphFrom} onChange={e => setGraphFrom(e.target.value)}
              className="border border-slate-300 rounded px-2 py-1 text-sm">
              <option value="">Reuse stored graph</option>
              {graphReductions.map((r: string) => <option key={r} value={r}>Rebuild from {r}</option>)}
            </select>
          </div>
          <div>
            <label className="text-xs text-slate-500 block mb-1"
              title="Dims used when the graph is rebuilt (also used if the object has no stored graph)">
              PCs in graph
            </label>
            <input type="number" value={numPcs} min={2} onChange={e => setNumPcs(Number(e.target.value))}
              disabled={!graphFrom} className="border border-slate-300 rounded px-2 py-1 text-sm w-20 disabled:opacity-50" />
          </div>
          <div>
            <label className="text-xs text-slate-500 block mb-1">New column name</label>
            <input value={columnName} onChange={e => setCustomColumn(e.target.value)}
              className={`border rounded px-2 py-1 text-sm w-48 font-mono ${columnExists ? 'border-red-400' : 'border-slate-300'}`} />
          </div>
          <label className={`flex items-center gap-1.5 text-sm ${isPreset ? 'cursor-pointer' : 'opacity-50 cursor-not-allowed'}`}
            title={isPreset ? '' : 'Only available for objects loaded from a preset'}>
            <input type="checkbox" checked={saveToOriginal && isPreset} disabled={!isPreset}
              onChange={e => setSaveToOriginal(e.target.checked)} />
            <span>Add to original preset object</span>
          </label>
          <button onClick={runAnalysis} disabled={loading || !columnName}
            className="bg-indigo-600 hover:bg-indigo-700 text-white px-4 py-2 rounded text-sm disabled:opacity-50">
            {taskId ? `Running… ${elapsedSec}s` : loading ? 'Running…' : 'Run re-clustering'}
          </button>
          {taskId && (
            <button onClick={cancelAnalysis}
              className="px-4 py-2 border border-red-300 text-red-600 text-sm font-medium rounded hover:bg-red-50 transition-colors">
              Cancel
            </button>
          )}
        </div>
        {columnExists && !taskId && (
          <p className="text-xs text-red-600">A metadata column named "{columnName}" already exists.</p>
        )}
        <details className="text-xs text-slate-600 bg-white border border-slate-200 rounded-lg px-3 py-2">
          <summary className="cursor-pointer font-medium text-slate-700">How to choose a cluster resolution</summary>
          <div className="mt-2 space-y-2 leading-relaxed">
            <p>
              The resolution controls how finely the Louvain/SLM algorithm splits the neighbour graph.{' '}
              <b>Higher values give more, smaller clusters</b>; lower values give fewer, broader ones. It changes
              the granularity only. The graph, and so which cells are similar to each other, stays the same.
            </p>
            <ul className="list-disc pl-5 space-y-1">
              <li><b>0.1–0.4</b>: coarse, major lineages (e.g. T cells vs B cells vs myeloid).</li>
              <li><b>0.5–1.0</b>: the usual range for cell types. Seurat's default is 0.8; the Seurat pipeline here defaults to 0.5.</li>
              <li><b>1.0–2.0+</b>: fine subtypes and cell states. Useful for rare populations, but more clusters
                differ only by technical effects (cell cycle, mitochondrial or ribosomal content, doublets).</li>
            </ul>
            <p>
              There is no "correct" value. The right resolution is the one whose clusters are biologically
              interpretable. Bigger datasets usually need a higher resolution to resolve the same populations, and
              the cluster count doesn't change linearly: a small step can leave it unchanged or split several
              clusters at once.
            </p>
            <p><b>A practical approach:</b></p>
            <ol className="list-decimal pl-5 space-y-1">
              <li>Start near the object's current resolution and move in steps of 0.1–0.3. Each run goes into its own column, so you can compare them side by side.</li>
              <li>Check the clusters against known markers in <b>Feature Plot</b> / <b>Violin Plot</b>, or run <b>DGE — Clusters</b> on the new column (requires "Add to original preset object").</li>
              <li><b>Under-clustered</b>: one cluster expresses markers of two distinct cell types → increase the resolution.</li>
              <li><b>Over-clustered</b>: neighbouring clusters share the same markers with no clear distinguishing genes, or tiny clusters appear → decrease it.</li>
            </ol>
            <p className="text-slate-500">
              To focus on one population in more detail, <b>Sub-cluster</b> is usually better than raising the
              resolution of the whole object. It recomputes variable genes and PCA for just those cells.
            </p>
            {(() => {
              // Clusterings already in the object (Seurat's "<graph>_res.X", the pipeline's
              // "<reduction>.cluster.X", previous re-cluster runs), as a reference point.
              const existing = Object.keys(meta.metadata)
                .filter(c => c === 'seurat_clusters' || /(_res\.|\.cluster\.)\d/.test(c))
                .map(c => [c, new Set(meta.metadata[c] as string[]).size] as const)
              return existing.length > 0 && (
                <div>
                  <p className="font-medium text-slate-700">Clusterings already in this object:</p>
                  <div className="flex flex-wrap gap-1.5 mt-1">
                    {existing.map(([c, n]) => (
                      <span key={c} className="px-2 py-0.5 bg-slate-100 rounded-full font-mono">{c}: {n} clusters</span>
                    ))}
                  </div>
                </div>
              )
            })()}
          </div>
        </details>
        <p className="text-xs text-slate-400">
          {saveToOriginal && isPreset
            ? <>The new column is written into <code>{meta.preset_project}/{meta.preset_name}.rds</code> on the server, so it persists and can be used by DGE, sub-clustering, and other server-side analyses.</>
            : <>The new column is added to this session only — you can colour by it in every plot tab, but server-side analyses (DGE, sub-clustering, CellChat) read the file on disk and won't see it. Tick "Add to original preset object" to keep it.</>}
        </p>
        {(taskId || (runFailed && runLog)) && (
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-slate-600">R log</span>
              {taskId
                ? <span className="text-xs text-amber-600 animate-pulse">● running… {elapsedSec}s elapsed</span>
                : <span className="text-xs text-red-600">✗ error</span>}
            </div>
            <pre ref={runLogRef}
              className="text-xs font-mono bg-slate-900 text-slate-100 rounded-lg p-3 overflow-auto max-h-48 whitespace-pre-wrap leading-relaxed">
              {runLog || '(waiting for output…)'}
            </pre>
          </div>
        )}
        {!taskId && log && <p className="text-xs text-slate-500 font-mono whitespace-pre-wrap">{log}</p>}
      </div>

      {result && meta.metadata[result.column] && (
        <div className="bg-white rounded-lg border border-slate-200 p-4 space-y-3">
          <div className="flex flex-wrap gap-1.5 text-xs">
            {Object.entries(result.cluster_sizes).map(([cl, n]) => (
              <span key={cl} className="px-2 py-0.5 bg-slate-100 text-slate-600 rounded-full font-mono">
                {cl}: {n.toLocaleString()}
              </span>
            ))}
          </div>
          <UMAPTabMemo meta={meta} reduction={reduction} colorBy={result.column}
            splitBy="" selectedClusters={previewVals} />
        </div>
      )}
    </div>
  )
}
const ReclusterTabMemo = memo(ReclusterTab)

// ── Metadata summary ───────────────────────────────────────────────────────────
interface ColumnStats {
  name: string
  type: 'numeric' | 'categorical'
  nMissing: number
  nUnique?: number
  mean?: number
  sd?: number
  min?: number
  max?: number
  median?: number
  q1?: number
  q3?: number
  levels?: { value: string; count: number }[]
}

function summarizeColumn(name: string, values: string[]): ColumnStats {
  const nonMissing = values.filter(v => v !== '' && v != null && v !== 'NA')
  const nMissing = values.length - nonMissing.length
  const nums = nonMissing.map(Number)
  const isNumeric = nonMissing.length > 0 && nums.every(n => !isNaN(n))

  if (isNumeric) {
    const sorted = [...nums].sort((a, b) => a - b)
    const n = sorted.length
    const mean = sorted.reduce((s, v) => s + v, 0) / n
    const variance = n > 1 ? sorted.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1) : 0
    const quantile = (p: number) => {
      const idx = p * (n - 1)
      const lo = Math.floor(idx); const hi = Math.ceil(idx)
      return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo)
    }
    return {
      name, type: 'numeric', nMissing,
      mean, sd: Math.sqrt(variance),
      min: sorted[0], max: sorted[n - 1],
      median: quantile(0.5), q1: quantile(0.25), q3: quantile(0.75),
    }
  }

  const counts = new Map<string, number>()
  for (const v of nonMissing) counts.set(v, (counts.get(v) ?? 0) + 1)
  const levels = [...counts.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count)
  return { name, type: 'categorical', nMissing, nUnique: levels.length, levels }
}

function fmtStat(v?: number) {
  if (v === undefined || isNaN(v)) return '–'
  return (Math.abs(v) >= 1000 || (Math.abs(v) < 0.01 && v !== 0)) ? v.toExponential(2) : v.toFixed(2)
}

function MetadataTab({ meta }: { meta: SeuratMeta }) {
  const cols  = useMemo(() => Object.keys(meta.metadata), [meta])
  const stats = useMemo(() => cols.map(c => summarizeColumn(c, meta.metadata[c] ?? [])), [cols, meta])

  function downloadMetadataCsv() {
    const rows = meta.cells.map((cell, i) =>
      Object.fromEntries([['cell', cell], ...cols.map(c => [c, meta.metadata[c]?.[i] ?? ''])]))
    downloadCSVData(rows, 'metadata.csv')
  }

  return (
    <div className="p-4 space-y-4">
      <div className="flex items-center justify-between">
        <div className="text-sm text-slate-500">
          {meta.n_cells.toLocaleString()} cells &middot; {cols.length} metadata columns
        </div>
        <button onClick={downloadMetadataCsv}
          className="text-xs font-medium text-indigo-600 border border-indigo-200 rounded px-3 py-1.5 hover:bg-indigo-50">
          ⬇ Download metadata CSV
        </button>
      </div>

      <div className="overflow-auto rounded-lg border border-slate-200 max-h-[70vh]">
        <table className="text-xs w-full">
          <thead className="bg-slate-50 border-b sticky top-0">
            <tr>
              <th className="text-left px-3 py-2 font-medium whitespace-nowrap">Column</th>
              <th className="text-left px-3 py-2 font-medium whitespace-nowrap">Type</th>
              <th className="text-left px-3 py-2 font-medium whitespace-nowrap">Missing</th>
              <th className="text-left px-3 py-2 font-medium">Summary</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {stats.map(s => (
              <tr key={s.name} className="align-top hover:bg-slate-50">
                <td className="px-3 py-2 font-medium text-slate-700 whitespace-nowrap">{s.name}</td>
                <td className="px-3 py-2 text-slate-500 whitespace-nowrap">{s.type}</td>
                <td className="px-3 py-2 text-slate-500 whitespace-nowrap">{s.nMissing}</td>
                <td className="px-3 py-2 text-slate-600">
                  {s.type === 'numeric' ? (
                    <span>
                      mean {fmtStat(s.mean)} &plusmn; {fmtStat(s.sd)} &middot; median {fmtStat(s.median)} [{fmtStat(s.q1)}–{fmtStat(s.q3)}]
                      &middot; range [{fmtStat(s.min)}–{fmtStat(s.max)}]
                    </span>
                  ) : (
                    <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                      <span className="text-slate-400 whitespace-nowrap">{s.nUnique} levels</span>
                      {s.levels?.slice(0, 8).map(l => (
                        <span key={l.value} className="whitespace-nowrap">
                          <span className="font-medium">{l.value}</span>: {l.count}
                        </span>
                      ))}
                      {s.levels && s.levels.length > 8 && (
                        <span className="text-slate-400 whitespace-nowrap">+{s.levels.length - 8} more</span>
                      )}
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
const MetadataTabMemo = memo(MetadataTab)

// ── Pathway Analysis tab ───────────────────────────────────────────────────────
const MSIGDB_CAT_LABEL: Record<string, string> = {
  H:  'Hallmark',
  C1: 'C1 — Positional',
  C2: 'C2 — Curated',
  C3: 'C3 — Regulatory',
  C4: 'C4 — Computational',
  C5: 'C5 — Ontology',
  C6: 'C6 — Oncogenic',
  C7: 'C7 — Immunologic',
  C8: 'C8 — Cell type',
  M1: 'M1 — Positional (mouse)',
  M2: 'M2 — Curated (mouse)',
  M3: 'M3 — Regulatory (mouse)',
  M4: 'M4 — Computational (mouse)',
  M5: 'M5 — Ontology (mouse)',
  M6: 'M6 — Oncogenic (mouse)',
  M7: 'M7 — Immunologic (mouse)',
  M8: 'M8 — Cell type (mouse)',
}

function pathwayLabel(key: string): string {
  const fixed: Record<string, string> = {
    'ORA.FULL.GO':   'ORA — GO (all sig.)',
    'ORA.UP.GO':     'ORA — GO (up)',
    'ORA.DOWN.GO':   'ORA — GO (down)',
    'ORA.FULL.KEGG': 'ORA — KEGG (all)',
    'ORA.UP.KEGG':   'ORA — KEGG (up)',
    'ORA.DOWN.KEGG': 'ORA — KEGG (down)',
    'ORA.FULL.WP':   'ORA — WikiPathways (all)',
    'ORA.UP.WP':     'ORA — WikiPathways (up)',
    'ORA.DOWN.WP':   'ORA — WikiPathways (down)',
    'GSEA.GO':       'GSEA — GO',
    'GSEA.KEGG':     'GSEA — KEGG',
    'GSEA.WP':       'GSEA — WikiPathways',
  }
  if (fixed[key]) return fixed[key]
  // ORA.FULL.MSigDB.C2 → ORA — MSigDB C2 — Curated
  // GSEA.MSigDB.H      → GSEA — MSigDB Hallmark
  const oraMatch  = key.match(/^ORA\.FULL\.MSigDB\.(.+)$/)
  const gseaMatch = key.match(/^GSEA\.MSigDB\.(.+)$/)
  const cat = (oraMatch ?? gseaMatch)?.[1]
  if (cat) {
    const catLabel = MSIGDB_CAT_LABEL[cat] ?? cat
    return oraMatch ? `ORA — MSigDB ${catLabel}` : `GSEA — MSigDB ${catLabel}`
  }
  return key
}

function downloadCSVData(rows: Record<string, unknown>[], filename: string) {
  if (!rows.length) return
  const cols = Object.keys(rows[0])
  const escape = (v: unknown) => {
    const s = String(v ?? '')
    return /[,"\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  const csv = [cols.join(','), ...rows.map(r => cols.map(c => escape(r[c])).join(','))].join('\r\n')
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }))
  const a = document.createElement('a'); a.href = url; a.download = filename; a.click()
  URL.revokeObjectURL(url)
}

type PathwayRow = Record<string, unknown>

// Results are keyed like ORA.UP.GO / GSEA.KEGG / ORA.FULL.MSigDB.H — split them into
// (database, column) so the overview grid can lay them out as a matrix instead of
// one long row of pills.
const PATHWAY_COLS = [
  { key: 'ORA.FULL', label: 'ORA · all sig.' },
  { key: 'ORA.UP',   label: 'ORA · up' },
  { key: 'ORA.DOWN', label: 'ORA · down' },
  { key: 'GSEA',     label: 'GSEA' },
] as const
const PATHWAY_DB_LABEL: Record<string, string> = { GO: 'GO', KEGG: 'KEGG', WP: 'WikiPathways' }

function parsePathwayKey(key: string): { db: string; col: string } | null {
  let m = key.match(/^(ORA\.(?:FULL|UP|DOWN))\.(GO|KEGG|WP)$/) ?? key.match(/^(GSEA)\.(GO|KEGG|WP)$/)
  if (m) return { col: m[1], db: PATHWAY_DB_LABEL[m[2]] }
  m = key.match(/^(ORA\.FULL|GSEA)\.MSigDB\.(.+)$/)
  if (m) return { col: m[1], db: `MSigDB ${MSIGDB_CAT_LABEL[m[2]] ?? m[2]}` }
  return null
}

// R emits a single {status: "..."} row when a method/database returned nothing.
const realRows = (rows?: PathwayRow[]) => (rows && rows.length && !('status' in rows[0]) ? rows : [])
const padjOf = (r: PathwayRow) => Number(r['p.adjust'] ?? r.pvalue ?? 1)
const genesOf = (r: PathwayRow) => String(r.geneID ?? '').split('/').filter(Boolean)
const rowId = (r: PathwayRow) => `${r.ONTOLOGY ?? ''}|${r.ID ?? r.Description}`

// Comma/space-separated terms; a gene matches whole symbols only (case-insensitive),
// a keyword matches anywhere in the pathway name or ID.
function splitTerms(q: string) { return q.split(/[,\s]+/).map(t => t.trim().toLowerCase()).filter(Boolean) }

function PathwayOverviewGrid({ results, active, onSelect }: {
  results: Record<string, PathwayRow[]>; active: string; onSelect: (key: string) => void
}) {
  const keys = Object.keys(results)
  const parsed = keys.map(k => ({ key: k, p: parsePathwayKey(k) }))
  const dbs = [...new Set(parsed.filter(x => x.p).map(x => x.p!.db))]
  const cols = PATHWAY_COLS.filter(c => parsed.some(x => x.p?.col === c.key))
  const other = parsed.filter(x => !x.p).map(x => x.key)
  const cell = (key: string | undefined) => {
    if (!key) return <td className="px-2 py-1.5 text-center text-slate-300">·</td>
    const n = realRows(results[key]).length
    return (
      <td className="px-1 py-1 text-center">
        <button onClick={() => onSelect(key)} title={pathwayLabel(key)}
          className={`w-full min-w-[64px] px-2 py-1 rounded text-xs font-medium transition-colors
            ${active === key ? 'bg-indigo-600 text-white'
              : n === 0 ? 'bg-slate-50 text-slate-300 hover:bg-slate-100'
              : 'bg-indigo-50 text-indigo-700 hover:bg-indigo-100'}`}>
          {n}
        </button>
      </td>
    )
  }
  return (
    <div className="space-y-2">
      <div className="overflow-x-auto">
        <table className="text-xs">
          <thead>
            <tr>
              <th className="text-left pr-4 py-1 font-medium text-slate-500">Database</th>
              {cols.map(c => <th key={c.key} className="px-2 py-1 font-medium text-slate-500 whitespace-nowrap">{c.label}</th>)}
            </tr>
          </thead>
          <tbody>
            {dbs.map(db => (
              <tr key={db}>
                <td className="pr-4 py-1 text-slate-700 whitespace-nowrap">{db}</td>
                {cols.map(c => <Fragment key={c.key}>{cell(parsed.find(x => x.p?.db === db && x.p.col === c.key)?.key)}</Fragment>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {other.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {other.map(k => (
            <button key={k} onClick={() => onSelect(k)}
              className={`px-3 py-1 rounded-full text-xs font-medium ${active === k ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>
              {pathwayLabel(k)} ({realRows(results[k]).length})
            </button>
          ))}
        </div>
      )}
      <p className="text-xs text-slate-400">Numbers = significant pathways in each result. Click one to open it below.</p>
    </div>
  )
}

// One search box over every result table — so finding "interferon" or every pathway
// containing STAT1 doesn't mean clicking through each method × database in turn.
function PathwayGlobalSearch({ results, onOpen }: {
  results: Record<string, PathwayRow[]>; onOpen: (key: string, term: string) => void
}) {
  const [query, setQuery] = useState('')
  const terms = splitTerms(query)
  const hits = useMemo(() => {
    if (!terms.length) return []
    const out: { key: string; row: PathwayRow; genes: string[] }[] = []
    for (const [key, rows] of Object.entries(results)) {
      for (const row of realRows(rows)) {
        const name = `${row.Description ?? ''} ${row.ID ?? ''}`.toLowerCase()
        const genes = genesOf(row).filter(g => terms.includes(g.toLowerCase()))
        if (genes.length || terms.some(t => name.includes(t))) out.push({ key, row, genes })
      }
    }
    return out.sort((a, b) => padjOf(a.row) - padjOf(b.row))
  }, [results, query])

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-3">
        <input value={query} onChange={e => setQuery(e.target.value)}
          placeholder="Search all results — pathway keyword or gene (e.g. interferon, STAT1)"
          className="border border-slate-300 rounded px-3 py-1.5 text-sm w-[420px] max-w-full focus:outline-none focus:ring-1 focus:ring-indigo-400" />
        {query && <button onClick={() => setQuery('')} className="text-xs text-slate-400 hover:text-red-500">✕ Clear</button>}
        {terms.length > 0 && (
          <span className="text-xs text-slate-400">
            {hits.length} match{hits.length === 1 ? '' : 'es'} in {new Set(hits.map(h => h.key)).size} result table(s)
          </span>
        )}
        {hits.length > 0 && (
          <button onClick={() => downloadCSVData(hits.map(h => ({ result: pathwayLabel(h.key), ...h.row })), 'pathway_search.csv')}
            className="ml-auto px-3 py-1.5 text-xs border border-slate-300 rounded hover:bg-slate-50 text-slate-600">
            ↓ Download matches
          </button>
        )}
      </div>
      {hits.length > 0 && (
        <div className="overflow-auto rounded-lg border border-slate-200 max-h-[40vh]">
          <table className="text-xs w-full">
            <thead className="bg-slate-50 border-b sticky top-0">
              <tr>
                {['Result', 'Pathway', 'p.adjust', 'NES / GeneRatio', 'Genes', 'Matched genes'].map(h =>
                  <th key={h} className="text-left px-3 py-2 font-medium whitespace-nowrap">{h}</th>)}
              </tr>
            </thead>
            <tbody className="divide-y">
              {hits.slice(0, 300).map(({ key, row, genes }, i) => (
                <tr key={i} onClick={() => onOpen(key, String(row.Description ?? row.ID ?? ''))}
                  className="hover:bg-indigo-50 cursor-pointer" title="Open in its result table">
                  <td className="px-3 py-1.5 text-slate-500 whitespace-nowrap">{pathwayLabel(key)}</td>
                  <td className="px-3 py-1.5 text-slate-700 max-w-md truncate" title={String(row.Description ?? '')}>
                    {row.ONTOLOGY ? <span className="text-slate-400 mr-1">[{String(row.ONTOLOGY)}]</span> : null}
                    {String(row.Description ?? row.ID ?? '')}
                  </td>
                  <td className="px-3 py-1.5 text-slate-600">{padjOf(row).toExponential(2)}</td>
                  <td className="px-3 py-1.5 text-slate-600">
                    {'NES' in row ? Number(row.NES).toFixed(2) : String(row.GeneRatio ?? '')}
                  </td>
                  <td className="px-3 py-1.5 text-slate-600">{String(row.Count ?? row.setSize ?? '')}</td>
                  <td className="px-3 py-1.5 font-mono text-indigo-700">{genes.join(', ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {hits.length > 300 && <p className="text-xs text-slate-400 px-3 py-2">Showing the 300 most significant — refine the search or download all matches.</p>}
        </div>
      )}
    </div>
  )
}

// Filter bar + dotplot + table for one result. The dotplot follows the table: it shows
// the ticked pathways, or else the top N of whatever passes the current filters.
function PathwayResultView({ rows: rawRows, label, initialKeyword = '' }: {
  rows: PathwayRow[]; label: string; initialKeyword?: string
}) {
  const rows = realRows(rawRows)
  const [keyword,  setKeyword]  = useState(initialKeyword)
  const [geneQ,    setGeneQ]    = useState('')
  const [padjMax,  setPadjMax]  = useState(1)
  const [onts,     setOnts]     = useState<string[]>([])
  const [subcat,   setSubcat]   = useState('')
  const [direction, setDirection] = useState<'all' | 'up' | 'down'>('all')
  const [sortCol,  setSortCol]  = useState('p.adjust')
  const [sortDir,  setSortDir]  = useState<1 | -1>(1)
  const [topN,     setTopN]     = useState(20)
  const [showAll,  setShowAll]  = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())

  if (!rawRows || rawRows.length === 0) return <p className="text-xs text-slate-400 p-4">No results.</p>
  if (rows.length === 0) return <p className="text-xs text-slate-400 p-4">{String(rawRows[0].status)}</p>

  const isGSEA = 'NES' in rows[0]
  const ontologies = 'ONTOLOGY' in rows[0] ? [...new Set(rows.map(r => String(r.ONTOLOGY)))].sort() : []
  // KEGG results carry a category/subcategory (e.g. "Immune system") per pathway.
  const subcats = 'subcategory' in rows[0] ? [...new Set(rows.map(r => String(r.subcategory ?? '')).filter(Boolean))].sort() : []
  const kwTerms = splitTerms(keyword)
  const geneTerms = splitTerms(geneQ)

  const filtered = rows
    .filter(r => !kwTerms.length || kwTerms.some(t => `${r.Description ?? ''} ${r.ID ?? ''}`.toLowerCase().includes(t)))
    .filter(r => {
      if (!geneTerms.length) return true
      const g = new Set(genesOf(r).map(x => x.toLowerCase()))
      return geneTerms.every(t => g.has(t))
    })
    .filter(r => padjOf(r) <= padjMax)
    .filter(r => !onts.length || onts.includes(String(r.ONTOLOGY)))
    .filter(r => !subcat || String(r.subcategory) === subcat)
    .filter(r => direction === 'all' || (direction === 'up' ? Number(r.NES) > 0 : Number(r.NES) < 0))
    .sort((a, b) => {
      const av = a[sortCol]; const bv = b[sortCol]
      const an = sortCol === 'GeneRatio' ? parseGeneRatio(av) : Number(av)
      const bn = sortCol === 'GeneRatio' ? parseGeneRatio(bv) : Number(bv)
      if (!isNaN(an) && !isNaN(bn)) return (an - bn) * sortDir
      return String(av ?? '').localeCompare(String(bv ?? '')) * sortDir
    })

  const byPadj = [...filtered].sort((a, b) => padjOf(a) - padjOf(b))
  const plotRows = selected.size > 0 ? rows.filter(r => selected.has(rowId(r))) : byPadj.slice(0, topN)

  // Most useful columns first; anything else the method returns follows, gene list last.
  const lead = ['Description', 'ONTOLOGY', 'subcategory', 'p.adjust', isGSEA ? 'NES' : 'GeneRatio', isGSEA ? 'setSize' : 'Count']
  const present = Object.keys(rows[0]).filter(c => c !== 'geneID' && c !== 'idx')
  const cols = [...lead.filter(c => present.includes(c)), ...present.filter(c => !lead.includes(c)), 'geneID']

  function toggleSort(col: string) {
    if (sortCol === col) setSortDir(d => (d === 1 ? -1 : 1))
    else { setSortCol(col); setSortDir(col === 'p.adjust' || col === 'pvalue' || col === 'qvalue' ? 1 : -1) }
  }
  function toggleRow(id: string) {
    setSelected(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n })
  }
  const isFiltered = kwTerms.length || geneTerms.length || padjMax < 1 || onts.length || subcat || direction !== 'all'
  const safeFilename = label.replace(/[^a-zA-Z0-9_-]/g, '_')
  const shown = showAll ? filtered : filtered.slice(0, 200)

  return (
    <div className="space-y-3">
      {/* Filters */}
      <div className="flex flex-wrap items-end gap-3 bg-slate-50 rounded-lg p-3">
        <div>
          <label className="text-xs text-slate-500 block mb-1">Pathway name contains</label>
          <input value={keyword} onChange={e => setKeyword(e.target.value)} placeholder="e.g. interferon, T cell"
            className="border border-slate-300 rounded px-2 py-1 text-sm w-56 focus:outline-none focus:ring-1 focus:ring-indigo-400" />
        </div>
        <div>
          <label className="text-xs text-slate-500 block mb-1">Contains gene(s) <span className="text-slate-400">(all of)</span></label>
          <input value={geneQ} onChange={e => setGeneQ(e.target.value)} placeholder="e.g. STAT1, IRF7"
            className="border border-slate-300 rounded px-2 py-1 text-sm w-44 font-mono focus:outline-none focus:ring-1 focus:ring-indigo-400" />
        </div>
        <div>
          <label className="text-xs text-slate-500 block mb-1">p.adjust ≤</label>
          <select value={padjMax} onChange={e => setPadjMax(Number(e.target.value))}
            className="border border-slate-300 rounded px-2 py-1 text-sm">
            {[1, 0.05, 0.01, 0.001, 1e-5].map(v => <option key={v} value={v}>{v === 1 ? 'any' : v}</option>)}
          </select>
        </div>
        {ontologies.length > 1 && (
          <div>
            <label className="text-xs text-slate-500 block mb-1">GO ontology</label>
            <div className="flex gap-1">
              {ontologies.map(o => (
                <button key={o} onClick={() => setOnts(prev => prev.includes(o) ? prev.filter(x => x !== o) : [...prev, o])}
                  title={{ BP: 'Biological process', CC: 'Cellular component', MF: 'Molecular function' }[o] ?? o}
                  className={`px-2 py-1 rounded text-xs border ${onts.includes(o) ? 'bg-indigo-600 border-indigo-600 text-white' : 'bg-white border-slate-300 text-slate-600'}`}>
                  {o}
                </button>
              ))}
            </div>
          </div>
        )}
        {subcats.length > 1 && (
          <div>
            <label className="text-xs text-slate-500 block mb-1">KEGG category</label>
            <select value={subcat} onChange={e => setSubcat(e.target.value)}
              className="border border-slate-300 rounded px-2 py-1 text-sm max-w-[220px]">
              <option value="">All</option>
              {subcats.map(c => <option key={c} value={c}>{c} ({rows.filter(r => r.subcategory === c).length})</option>)}
            </select>
          </div>
        )}
        {isGSEA && (
          <div>
            <label className="text-xs text-slate-500 block mb-1">Direction</label>
            <select value={direction} onChange={e => setDirection(e.target.value as any)}
              className="border border-slate-300 rounded px-2 py-1 text-sm">
              <option value="all">All</option>
              <option value="up">Activated (NES &gt; 0)</option>
              <option value="down">Suppressed (NES &lt; 0)</option>
            </select>
          </div>
        )}
        {isFiltered ? (
          <button onClick={() => { setKeyword(''); setGeneQ(''); setPadjMax(1); setOnts([]); setSubcat(''); setDirection('all') }}
            className="text-xs text-slate-400 hover:text-red-500 py-1.5">✕ Reset filters</button>
        ) : null}
        <span className="text-xs text-slate-500 py-1.5 ml-auto">{filtered.length} of {rows.length} pathways</span>
      </div>

      {/* Dotplot */}
      <div>
        <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500 mb-1">
          {selected.size > 0 ? (
            <>
              <span>Plotting <b>{selected.size}</b> ticked pathway{selected.size === 1 ? '' : 's'}</span>
              <button onClick={() => setSelected(new Set())} className="text-indigo-600 hover:underline">Clear selection</button>
            </>
          ) : (
            <>
              <span>Plotting top</span>
              <select value={topN} onChange={e => setTopN(Number(e.target.value))}
                className="border border-slate-300 rounded px-1.5 py-0.5 text-xs">
                {[10, 20, 30, 50].map(n => <option key={n}>{n}</option>)}
              </select>
              <span>{isFiltered ? 'filtered ' : ''}pathways by p.adjust — tick rows in the table to plot your own selection.</span>
            </>
          )}
        </div>
        {plotRows.length > 0
          ? <PathwayDotplot rows={plotRows} label={label} />
          : <p className="text-xs text-slate-400 p-4">No pathways match the current filters.</p>}
      </div>

      {/* Table */}
      <div className="flex items-center gap-3">
        <span className="text-xs text-slate-400">
          Showing {shown.length} of {filtered.length}
          {!showAll && filtered.length > 200 && (
            <button onClick={() => setShowAll(true)} className="ml-2 text-indigo-600 hover:underline">show all</button>
          )}
        </span>
        <button onClick={() => downloadCSVData(filtered, `${safeFilename}${isFiltered ? '_filtered' : ''}.csv`)}
          disabled={!filtered.length}
          className="ml-auto px-3 py-1.5 text-xs border border-slate-300 rounded hover:bg-slate-50 text-slate-600 disabled:opacity-50">
          ↓ Download {isFiltered ? 'filtered ' : ''}CSV
        </button>
        {isFiltered ? (
          <button onClick={() => downloadCSVData(rows, `${safeFilename}.csv`)}
            className="px-3 py-1.5 text-xs border border-slate-300 rounded hover:bg-slate-50 text-slate-600">
            ↓ Download all
          </button>
        ) : null}
      </div>
      <div className="overflow-auto rounded-lg border border-slate-200 max-h-[55vh]">
        <table className="text-xs w-full">
          <thead className="bg-slate-50 border-b sticky top-0">
            <tr>
              <th className="px-2 py-2" title="Tick to plot"></th>
              {cols.map(c => (
                <th key={c} onClick={() => c !== 'geneID' && toggleSort(c)}
                  className={`text-left px-3 py-2 font-medium whitespace-nowrap select-none ${c !== 'geneID' ? 'cursor-pointer hover:bg-slate-100' : ''}`}>
                  {c}
                  {c !== 'geneID' && (
                    <span className="ml-1 text-slate-400">
                      {sortCol === c ? (sortDir === 1 ? '▲' : '▼') : '⇅'}
                    </span>
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y">
            {shown.map(row => {
              const id = rowId(row)
              return (
                <tr key={id} className={selected.has(id) ? 'bg-indigo-50' : 'hover:bg-slate-50'}>
                  <td className="px-2 py-1.5">
                    <input type="checkbox" checked={selected.has(id)} onChange={() => toggleRow(id)} className="accent-indigo-600" />
                  </td>
                  {cols.map(c => (
                    <td key={c} className={`px-3 py-1.5 text-slate-600 truncate whitespace-nowrap ${c === 'Description' ? 'max-w-sm text-slate-800' : 'max-w-xs'}`}
                      title={String(row[c] ?? '')}>
                      {c === 'geneID' && geneTerms.length
                        ? genesOf(row).map((g, i) => (
                            <Fragment key={g}>{i > 0 && '/'}
                              <span className={geneTerms.includes(g.toLowerCase()) ? 'font-semibold text-indigo-700' : ''}>{g}</span>
                            </Fragment>))
                        : String(row[c] ?? '')}
                    </td>
                  ))}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function parseGeneRatio(val: unknown): number {
  if (typeof val === 'number') return val
  const s = String(val ?? '')
  const [a, b] = s.split('/').map(Number)
  return (b > 0) ? a / b : 0
}

function PathwayDotplot({ rows, label }: { rows: Record<string, unknown>[]; label: string }) {
  const graphDivRef = useRef<any>(null)

  async function handleDownloadPdf() {
    if (!graphDivRef.current) return
    try {
      const PlotlyLib = (window as any).Plotly
      if (!PlotlyLib) { toast.error('Plotly not ready — try again in a moment'); return }

      // Get SVG string from Plotly (vector, Illustrator-compatible)
      const svgStr: string = await PlotlyLib.toImage(graphDivRef.current, { format: 'svg' })
      // Plotly renders negative tick labels with the Unicode minus sign (U+2212), which
      // jsPDF's built-in fonts (WinAnsi-encoded) can't represent — it falls back to an
      // unrelated glyph (shows up as a stray "). Normalize to a plain ASCII hyphen first.
      const svgText = decodeURIComponent(svgStr.replace(/^data:image\/svg\+xml,/, '')).replace(/−/g, '-')

      // Parse dimensions from SVG viewBox / width / height
      const parser = new DOMParser()
      const svgDoc = parser.parseFromString(svgText, 'image/svg+xml')
      const svgEl  = svgDoc.querySelector('svg')!
      const svgW   = parseFloat(svgEl.getAttribute('width')  ?? '800')
      const svgH   = parseFloat(svgEl.getAttribute('height') ?? '600')

      // jsPDF uses mm; 1px = 0.2646 mm at 96 dpi
      const mmW = svgW * 0.2646
      const mmH = svgH * 0.2646

      const { jsPDF } = await import('jspdf')
      const { svg2pdf } = await import('svg2pdf.js')

      const doc = new jsPDF({
        orientation: mmW > mmH ? 'landscape' : 'portrait',
        unit: 'mm',
        format: [mmW, mmH],
      })

      await svg2pdf(svgEl, doc, { x: 0, y: 0, width: mmW, height: mmH })

      doc.save(`${label.replace(/[^a-zA-Z0-9_-]/g, '_')}.pdf`)
    } catch (e) {
      toast.error('Download failed: ' + String(e))
    }
  }

  if (!rows || rows.length === 0 || 'status' in rows[0]) return null
  const adjCol = 'p.adjust' in rows[0] ? 'p.adjust' : 'pvalue'
  const isGSEA = 'NES' in rows[0]

  // The caller picks which pathways to plot; order them by GeneRatio (ORA) or NES
  // (GSEA) ascending so the highest value appears at the top of the y-axis.
  const xOf = isGSEA
    ? (r: Record<string, unknown>) => Number(r.NES ?? 0)
    : (r: Record<string, unknown>) => parseGeneRatio(r.GeneRatio ?? r.generatio ?? 0)
  const top = [...rows].sort((a, b) => xOf(a) - xOf(b))

  const labels = top.map(r => String(r.Description ?? r.ID ?? ''))
  const padj   = top.map(r => Number(r[adjCol] ?? 1))
  const pMin   = Math.min(...padj)
  const pMax   = Math.max(...padj)

  // x: GeneRatio (ORA) or NES (GSEA, can be negative = down-regulated)
  const x      = top.map(xOf)
  const xLabel = isGSEA ? 'NES' : 'GeneRatio'

  // Dot size proportional to Count (ORA) or setSize (GSEA)
  const counts    = top.map(r => Number(r.Count ?? r.setSize ?? 10))
  const countMax  = Math.max(...counts, 1)
  const dotSizes  = counts.map(c => 8 + (c / countMax) * 22)
  const sizeLabel = isGSEA ? 'setSize' : 'Count'

  const hoverText = top.map((r, i) => [
    `<b>${labels[i]}</b>`,
    isGSEA
      ? `NES: ${Number(r.NES ?? 0).toFixed(3)}`
      : `GeneRatio: ${x[i].toFixed(4)} (${r.GeneRatio ?? ''})`,
    `${sizeLabel}: ${counts[i]}`,
    `p.adjust: ${padj[i].toExponential(2)}`,
  ].join('<br>'))

  const safeLabel = label.replace(/[^a-zA-Z0-9_-]/g, '_')

  return (
    <div>
      <div className="flex justify-end mb-1">
        <button onClick={handleDownloadPdf}
          className="px-3 py-1.5 text-xs border border-slate-300 rounded hover:bg-slate-50 text-slate-600 flex items-center gap-1">
          ↓ Download PDF (300 dpi)
        </button>
        <span className="ml-2" />
        <RFigureButton small build={() => buildDotplotSpec({
          term: labels, x, size: counts, color: padj,
          xLabel, sizeLabel, colorLabel: adjCol,
          title: label, filename: safeLabel,
        })} />
      </div>
    <Plot
      onInitialized={(_, gd) => { graphDivRef.current = gd }}
      onUpdate={(_, gd)      => { graphDivRef.current = gd }}
      data={[{
        type: 'scatter',
        mode: 'markers',
        x,
        y: labels,
        marker: {
          size: dotSizes,
          color: padj,
          colorscale: [['0', '#dc2626'], ['0.5', '#f97316'], ['1', '#3b82f6']],
          cmin: 0,
          cmax: 1,
          reversescale: false,
          colorbar: {
            title: { text: 'p.adjust', side: 'right' },
            thickness: 14,
            len: 0.6,
          },
          line: { color: '#94a3b8', width: 0.5 },
        },
        text: hoverText,
        hoverinfo: 'text',
      }]}
      layout={{
        margin: { l: 320, r: 160, t: 30, b: 70 },
        height: Math.max(400, top.length * 48 + 100),
        width: Math.max(960, top.length * 24 + 560),
        xaxis: {
          title: xLabel,
          zeroline: isGSEA,
          zerolinecolor: '#94a3b8',
        },
        yaxis: { automargin: true, tickfont: { size: 11 } },
        paper_bgcolor: 'transparent',
        plot_bgcolor: 'transparent',
        // Invisible legend-like annotation for dot size
        annotations: [
          { x: 1.18, y: 1.05, xref: 'paper', yref: 'paper',
            text: `<b>${sizeLabel}</b>`, showarrow: false,
            font: { size: 11, color: '#64748b' }, xanchor: 'center' },
          ...[0.25, 0.5, 1.0].map((frac, i) => ({
            x: 1.18, y: 0.85 - i * 0.15, xref: 'paper' as const, yref: 'paper' as const,
            text: `${Math.round(frac * countMax)}`,
            showarrow: false, font: { size: 10, color: '#64748b' }, xanchor: 'center' as const,
          })),
        ],
      }}
      config={{ displayModeBar: false, responsive: false }}
    />
    </div>
  )
}

// ── Per-method explanation ─────────────────────────────────────────────────────
const METHOD_INFO: Record<string, { what: string; columns: { col: string; meaning: string }[] }> = {
  ORA: {
    what: 'Over-Representation Analysis (ORA) tests whether your significant gene list contains more members of a gene set than expected by chance (Fisher\'s exact test / hypergeometric test). Only genes passing the p-value cutoff are used.',
    columns: [
      { col: 'GeneRatio', meaning: 'k/n — fraction of your significant genes that belong to this term.' },
      { col: 'BgRatio',   meaning: 'K/N — fraction of all background genes that belong to this term.' },
      { col: 'pvalue',    meaning: 'Raw hypergeometric p-value.' },
      { col: 'p.adjust',  meaning: 'BH-adjusted p-value. Use this as the primary significance filter.' },
      { col: 'qvalue',    meaning: 'FDR q-value (Storey method). An alternative to p.adjust.' },
      { col: 'Count',     meaning: 'Number of your significant genes in this term — the bar length in the chart.' },
      { col: 'geneID',    meaning: 'Gene symbols that overlap between your list and this term.' },
    ],
  },
  GSEA: {
    what: 'Gene Set Enrichment Analysis (GSEA) uses the full ranked gene list (sorted by log₂FC) and asks whether the members of a gene set are concentrated at the top or bottom of the ranking — without a significance cutoff. It is more sensitive than ORA for detecting pathway shifts.',
    columns: [
      { col: 'NES',       meaning: 'Normalized Enrichment Score. Positive = gene set enriched in up-regulated genes; negative = enriched in down-regulated genes.' },
      { col: 'pvalue',    meaning: 'Raw GSEA p-value (permutation-based).' },
      { col: 'p.adjust',  meaning: 'BH-adjusted p-value across all tested gene sets.' },
      { col: 'setSize',   meaning: 'Number of genes in this gene set that were present in your ranked list — the bar length in the chart.' },
      { col: 'geneID',    meaning: 'Leading-edge genes: the subset that drives the enrichment score.' },
    ],
  },
}

const DATABASE_INFO: Record<string, string> = {
  GO:    'Gene Ontology (GO) — three independent sub-ontologies: Biological Process (BP), Molecular Function (MF), and Cellular Component (CC). Covers most annotated gene functions.',
  KEGG:  'KEGG Pathway database — curated metabolic and signalling pathways. Gene IDs are ENTREZ-based; geneID column has been converted back to gene symbols.',
  WP:    'WikiPathways — community-curated, freely editable pathways. Broader coverage of emerging biology than KEGG.',
  MSigDB_H:  'MSigDB Hallmark — 50 well-defined biological states representing coherent and specific biological processes. Good starting point for high-level interpretation.',
  MSigDB_C1: 'MSigDB C1 — Positional gene sets: one set per cytogenetic band. Useful for detecting chromosomal amplifications or deletions.',
  MSigDB_C2: 'MSigDB C2 — Curated gene sets from pathway databases (KEGG, Reactome, BioCarta) and published literature. Very large collection.',
  MSigDB_C3: 'MSigDB C3 — Regulatory targets: genes sharing a transcription factor binding site (TFT) or miRNA seed sequence (MIR). Useful for upstream regulator analysis.',
  MSigDB_C4: 'MSigDB C4 — Computational gene sets defined by mining cancer microarray data. Cancer-focused.',
  MSigDB_C5: 'MSigDB C5 — Gene Ontology gene sets (BP, MF, CC). Overlaps with direct GO analysis but uses MSigDB curation.',
  MSigDB_C6: 'MSigDB C6 — Oncogenic signatures: gene sets up- or down-regulated by known oncogenes and tumour suppressors.',
  MSigDB_C7: 'MSigDB C7 — Immunologic signatures: gene sets representing cell states and perturbations in the immune system (ImmuneSigDB).',
  MSigDB_C8: 'MSigDB C8 — Cell type signature gene sets from single-cell studies. Useful for cell type deconvolution.',
  MSigDB_M1: 'MSigDB M1 — Mouse positional gene sets (one per cytogenetic band).',
  MSigDB_M2: 'MSigDB M2 — Mouse curated gene sets (Reactome, WikiPathways, literature).',
  MSigDB_M3: 'MSigDB M3 — Mouse regulatory target gene sets (TFT, MIR).',
  MSigDB_M5: 'MSigDB M5 — Mouse Gene Ontology gene sets (BP, MF, CC).',
  MSigDB_M8: 'MSigDB M8 — Mouse cell type signature gene sets from single-cell studies.',
}

function PathwayMethodExplanation({ methodKey, rows }: {
  methodKey: string
  rows: Record<string, unknown>[]
}) {
  const [open, setOpen] = useState(false)

  const isGSEA = methodKey.startsWith('GSEA')
  const methodType = isGSEA ? 'GSEA' : 'ORA'
  const info = METHOD_INFO[methodType]

  // Derive database label from key, e.g. ORA.FULL.MSigDB.C2 → MSigDB_C2
  let dbKey = ''
  if (methodKey.includes('GO'))     dbKey = 'GO'
  else if (methodKey.includes('KEGG')) dbKey = 'KEGG'
  else if (methodKey.includes('.WP'))  dbKey = 'WP'
  else {
    const m = methodKey.match(/MSigDB\.(.+)$/)
    if (m) dbKey = `MSigDB_${m[1]}`
  }
  const dbInfo = DATABASE_INFO[dbKey]

  const hasNoResults = rows.length === 0 || ('status' in rows[0])
  const resultCount  = hasNoResults ? 0 : rows.length

  // Which columns from the explanation actually appear in the data
  const dataCols = rows.length > 0 && !('status' in rows[0]) ? Object.keys(rows[0]) : []
  const relevantCols = info.columns.filter(c => dataCols.includes(c.col))

  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50 text-xs text-slate-600 overflow-hidden">
      <button
        onClick={() => setOpen(o => !o)}
        className="w-full flex items-center justify-between px-4 py-2.5 hover:bg-slate-100 transition-colors text-left">
        <div className="flex items-center gap-3">
          <span className="font-medium text-slate-700">{pathwayLabel(methodKey)}</span>
          {hasNoResults
            ? <span className="text-slate-400">no significant results</span>
            : <span className="text-indigo-600 font-medium">{resultCount} enriched terms</span>}
          {!hasNoResults && isGSEA && (() => {
            const pos = rows.filter(r => Number(r.NES ?? 0) > 0).length
            const neg = rows.filter(r => Number(r.NES ?? 0) < 0).length
            return <span className="text-slate-400">{pos} up · {neg} down</span>
          })()}
        </div>
        <span className="text-slate-400 ml-2">{open ? '▲ hide explanation' : '▼ show explanation'}</span>
      </button>

      {open && (
        <div className="px-4 pb-4 pt-1 space-y-3 border-t border-slate-200 bg-white">
          {/* Method */}
          <div>
            <p className="font-medium text-slate-700 mb-0.5">{methodType} method</p>
            <p className="text-slate-500 leading-relaxed">{info.what}</p>
          </div>

          {/* Database */}
          {dbInfo && (
            <div>
              <p className="font-medium text-slate-700 mb-0.5">Gene set database</p>
              <p className="text-slate-500 leading-relaxed">{dbInfo}</p>
            </div>
          )}

          {/* Chart legend */}
          {!hasNoResults && (
            <div>
              <p className="font-medium text-slate-700 mb-0.5">Bar chart</p>
              <p className="text-slate-500 leading-relaxed">
                Top 20 terms by adjusted p-value.
                {isGSEA
                  ? ' X = NES (positive = up-regulated pathway, negative = down-regulated). Dot size = setSize (genes in your ranked list matching the set). Dot colour = p.adjust (red = most significant, blue = least significant).'
                  : ' X = GeneRatio (k/n, fraction of your significant genes in the term). Dot size = Count (number of overlapping genes). Dot colour = p.adjust (red = most significant, blue = least significant).'}
              </p>
            </div>
          )}

          {/* Column guide */}
          {relevantCols.length > 0 && (
            <div>
              <p className="font-medium text-slate-700 mb-1">Table columns</p>
              <dl className="space-y-1">
                {relevantCols.map(({ col, meaning }) => (
                  <div key={col} className="flex gap-2">
                    <dt className="font-mono text-indigo-700 shrink-0 w-28">{col}</dt>
                    <dd className="text-slate-500">{meaning}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}

          {/* GSEA NES hint */}
          {!hasNoResults && isGSEA && (
            <div className="bg-amber-50 border border-amber-100 rounded px-3 py-2 text-amber-700">
              NES &gt; 0 → gene set enriched among <strong>up-regulated</strong> genes.
              NES &lt; 0 → enriched among <strong>down-regulated</strong> genes.
              Sort the table by NES to separate activated from repressed pathways.
            </div>
          )}
        </div>
      )}
    </div>
  )
}

const PATHWAY_METHODS = [
  { key: 'ORA',  label: 'ORA (over-representation)' },
  { key: 'GSEA', label: 'GSEA (ranked)' },
] as const
const PATHWAY_DATABASES = [
  { key: 'GO',     label: 'GO' },
  { key: 'KEGG',   label: 'KEGG' },
  { key: 'WP',     label: 'WikiPathways' },
  { key: 'MSIGDB', label: 'MSigDB' },
] as const
const MSIGDB_COLLECTIONS: Record<'hsa' | 'mmu', string[]> = {
  hsa: ['H', 'C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7', 'C8'],
  mmu: ['H', 'M1', 'M2', 'M3', 'M5', 'M8', 'C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7', 'C8'],
}

function PathwayTab({ meta, sessionId, dgeVersion = 0 }: {
  meta: SeuratMeta; sessionId: string
  dgeVersion?: number  // bumped whenever a DGE run/load/delete happens elsewhere, to trigger a refetch
}) {
  // Pathway analysis compares two groups, which only maps cleanly to DGE — Conditions
  // results (DGE — Clusters is one-vs-rest per cluster) — so only offer those here.
  // Sourced directly from the backend's persisted DGE cache (not from in-session component
  // state) so results already cached from a previous session — e.g. a preset that already
  // has DGE runs — show up immediately, without needing to re-run or "Load" them first.
  const [conditionsDgeResults, setConditionsDgeResults] = useState<DgeCacheEntry[]>([])

  useEffect(() => {
    let cancelled = false
    listDgeCache(sessionId).then(list => {
      if (!cancelled) setConditionsDgeResults(list.filter(e => e.mode === 'conditions' || e.mode === 'conditions2'))
    }).catch(() => {})
    return () => { cancelled = true }
  }, [sessionId, dgeVersion])

  const [species,     setSpecies]     = useState<'auto' | 'hsa' | 'mmu'>('auto')
  const [pvalCutoff,  setPvalCutoff]  = useState(0.05)
  // Running every method × database × MSigDB collection takes a long time, so the user
  // picks what to run. Defaults are the commonly used, fast-ish subset.
  const [pwMethods,   setPwMethods]   = useState<('ORA' | 'GSEA')[]>(['ORA', 'GSEA'])
  const [databases,   setDatabases]   = useState<('GO' | 'KEGG' | 'WP' | 'MSIGDB')[]>(['GO', 'KEGG'])
  const [msigdbCols,  setMsigdbCols]  = useState<string[]>(['H'])
  const [csvInput,    setCsvInput]    = useState<'session' | 'paste' | 'upload'>('session')
  const [selectedSaved, setSelectedSaved] = useState(0)
  const [pastedGenes, setPastedGenes] = useState('')
  const [uploadedFile, setUploadedFile] = useState<File | null>(null)
  const [taskId,      setTaskId]      = useState<string | null>(null)
  const [status,      setStatus]      = useState<'idle' | 'running' | 'done' | 'error'>('idle')
  const [results,     setResults]     = useState<Record<string, Record<string, unknown>[]> | null>(null)
  const [error,       setError]       = useState<string | null>(null)
  const [log,         setLog]         = useState<string>('')
  const [activeMethod, setActiveMethod] = useState<string>('')
  const [focusTerm,    setFocusTerm]    = useState('')  // prefilled keyword when opened from the global search
  const logRef = useRef<HTMLPreElement>(null)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const [cacheList,      setCacheList]      = useState<PathwayCacheEntry[]>(meta.pathway_cache ?? [])
  const [showCache,      setShowCache]      = useState(true)
  const [loadedCacheKey, setLoadedCacheKey] = useState<string | null>(null)
  const [deletingKey,    setDeletingKey]    = useState<string | null>(null)
  const [cacheNote,      setCacheNote]      = useState('')

  async function refreshCacheList() {
    try { setCacheList(await listPathwayCache(sessionId)) } catch { /* non-fatal */ }
  }

  function showResults(r: Record<string, Record<string, unknown>[]>) {
    setResults(r)
    setFocusTerm('')
    // Open the first result that actually found something, not just the first key.
    setActiveMethod(Object.keys(r).find(k => realRows(r[k]).length > 0) ?? Object.keys(r)[0] ?? '')
    setStatus('done')
  }

  async function loadCachedEntry(entry: PathwayCacheEntry) {
    setError(null); setLog(''); setCacheNote('Loading cached result…')
    try {
      const cached = await loadPathwayCacheEntry(sessionId, entry.cache_key)
      setSpecies(cached.species); setPvalCutoff(cached.pval_cutoff)
      setPwMethods(cached.methods); setDatabases(cached.databases); setMsigdbCols(cached.msigdb_collections)
      showResults(cached.result)
      setLoadedCacheKey(cached.cache_key)
      setCacheNote(`Loaded from cache (run at ${new Date(cached.created_at).toLocaleString()}).`)
    } catch (e: any) { setCacheNote(''); toast.error(e.response?.data?.detail || 'Failed to load cached result') }
  }

  async function deleteCachedEntry(entry: PathwayCacheEntry) {
    if (!window.confirm(`Delete cached pathway result "${entry.gene_source || entry.source_label}"? This can't be undone — re-running the same settings will recompute it.`)) return
    setDeletingKey(entry.cache_key)
    try {
      await deletePathwayCacheEntry(sessionId, entry.cache_key)
      setCacheList(prev => prev.filter(e => e.cache_key !== entry.cache_key))
      if (loadedCacheKey === entry.cache_key) setLoadedCacheKey(null)
    } catch (e: any) { toast.error(e.response?.data?.detail || 'Failed to delete cached result') }
    finally { setDeletingKey(null) }
  }

  // Auto-switch to session tab and select newest result when DGE — Conditions results arrive
  const prevSavedLen = useRef(0)
  useEffect(() => {
    if (conditionsDgeResults.length > prevSavedLen.current) {
      setCsvInput('session')
      setSelectedSaved(0)
    }
    prevSavedLen.current = conditionsDgeResults.length
  }, [conditionsDgeResults.length])

  useEffect(() => {
    if (!taskId || status !== 'running') return
    pollRef.current = setInterval(async () => {
      try {
        const res = await getPathwayResult(taskId)
        if (res.log) {
          setLog(res.log)
          setTimeout(() => { if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight }, 50)
        }
        if (res.status === 'done') {
          clearInterval(pollRef.current!)
          showResults(res.results ?? {})
          setLoadedCacheKey(res.cache_key ?? null)
          refreshCacheList()
        } else if (res.status === 'error') {
          clearInterval(pollRef.current!)
          setStatus('error')
          setError(res.error ?? 'Unknown error')
        } else if ((res.status as string) === 'cancelled') {
          clearInterval(pollRef.current!)
          setStatus('idle')
        }
      } catch {}
    }, 5000)
    return () => { if (pollRef.current) clearInterval(pollRef.current) }
  }, [taskId, status])

  async function handleRun() {
    // The backend treats an empty list as "run all", so never send one
    if (pwMethods.length === 0) { toast.error('Select at least one method (ORA / GSEA)'); return }
    if (databases.length === 0) { toast.error('Select at least one database'); return }
    if (databases.includes('MSIGDB') && msigdbCols.length === 0) {
      toast.error('Select at least one MSigDB collection, or untick MSigDB'); return
    }
    let csvData = ''
    let geneSource = ''

    if (csvInput === 'session') {
      const entry = conditionsDgeResults[selectedSaved]
      if (!entry) { toast.error('No DGE result selected'); return }
      let markers: Record<string, unknown>[]
      try {
        const cached = await loadDgeCacheEntry(sessionId, entry.cache_key)
        markers = cached.result.markers
      } catch (e: any) {
        toast.error(e.response?.data?.detail || 'Failed to load cached DGE result')
        return
      }
      if (markers.length === 0) { toast.error('Selected DGE result has no markers'); return }
      // Normalize column names: rename to standard format expected by the R script
      const rows = markers.map((r: any) => ({
        gene:    r.gene,
        pval:    r.p_val    ?? r.pval    ?? 1,
        logFC:   r.avg_log2FC ?? r.logFC  ?? 0,
        padj:    r.p_val_adj ?? r.padj   ?? 1,
        absLogFC: Math.abs(Number(r.avg_log2FC ?? r.logFC ?? 0)),
      }))
      csvData = JSON.stringify(rows)
      geneSource = `DGE ${entry.subset_by ? `[${entry.subset_by} ∈ ${entry.subset_values}] ` : ''}${entry.group_by}: ${entry.ident1 || '(all)'} vs ${entry.ident2 || 'others'} (${entry.test_use})`

    } else if (csvInput === 'paste') {
      if (!pastedGenes.trim()) { toast.error('Paste a gene list first'); return }
      const lines = pastedGenes.trim().split('\n')
      const hasHeader = isNaN(Number(lines[0].split(',')[1]))
      const header = hasHeader ? lines[0].split(',') : ['gene', 'pval', 'logFC', 'padj', 'absLogFC']
      const rows = (hasHeader ? lines.slice(1) : lines).map(l => {
        const parts = l.split(',')
        return Object.fromEntries(header.map((h, i) => [h.trim(), parts[i]?.trim() ?? '']))
      })
      csvData = JSON.stringify(rows)
      geneSource = `Pasted list (${rows.length} genes)`

    } else {
      if (!uploadedFile) { toast.error('Upload a CSV file first'); return }
      const text = await uploadedFile.text()
      const lines = text.trim().split('\n')
      const header = lines[0].split(',').map(s => s.trim().replace(/^"|"$/g, ''))
      const rows = lines.slice(1).map(l => {
        const parts = l.split(',')
        return Object.fromEntries(header.map((h, i) => [h, parts[i]?.trim().replace(/^"|"$/g, '') ?? '']))
      })
      csvData = JSON.stringify(rows)
      geneSource = `Uploaded ${uploadedFile.name}`
    }

    setStatus('running')
    setResults(null)
    setError(null)
    setLog('')
    setCacheNote('')
    setLoadedCacheKey(null)
    try {
      const res = await startPathwayAnalysis({
        session_id: sessionId, csv_data: csvData, species, pval_cutoff: pvalCutoff,
        methods: pwMethods, databases, msigdb_collections: msigdbCols, gene_source: geneSource,
      })
      if (res.cached) {
        showResults(res.results)
        setLoadedCacheKey(res.cache_key)
        setCacheNote(`Loaded from cache — same gene list and settings were run at ${new Date(res.created_at).toLocaleString()}.`)
      } else {
        setTaskId(res.task_id)
        toast.success('Pathway analysis started — this may take 5–15 minutes')
      }
    } catch (e: any) {
      setStatus('error')
      setError(e.response?.data?.detail ?? String(e))
    }
  }


  return (
    <div className="p-4 space-y-4">
      {/* Controls */}
      <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-4">
        <h3 className="font-semibold text-slate-700">Pathway Analysis</h3>
        <p className="text-xs text-slate-400">
          Runs the selected ORA / GSEA analyses against GO, KEGG, WikiPathways, and/or MSigDB using clusterProfiler.
          Each extra method, database, or MSigDB collection adds run time — select only what you need.
          Provide a ranked gene list from a DGE result (columns: gene, pval / p_val, logFC / avg_log2FC, padj / p_val_adj).
        </p>

        <div className="flex flex-wrap gap-4 items-end">
          <div>
            <label className="text-xs text-slate-500 block mb-1">Species</label>
            <select value={species} onChange={e => setSpecies(e.target.value as 'auto' | 'hsa' | 'mmu')}
              className="border border-slate-300 rounded px-3 py-1.5 text-sm">
              <option value="auto">Auto-detect</option>
              <option value="hsa">Human (hsa)</option>
              <option value="mmu">Mouse (mmu)</option>
            </select>
          </div>
          <div>
            <label className="text-xs text-slate-500 block mb-1">p-value cutoff</label>
            <input type="number" step="0.01" min="0.001" max="0.2"
              value={pvalCutoff} onChange={e => setPvalCutoff(Number(e.target.value))}
              className="border border-slate-300 rounded px-3 py-1.5 text-sm w-24" />
          </div>
          <div>
            <label className="text-xs text-slate-500 block mb-1">Method</label>
            <div className="flex gap-3 py-1.5">
              {PATHWAY_METHODS.map(m => (
                <label key={m.key} className="flex items-center gap-1.5 text-sm text-slate-600 cursor-pointer">
                  <input type="checkbox" className="accent-indigo-600" checked={pwMethods.includes(m.key)}
                    onChange={e => setPwMethods(prev => e.target.checked ? [...prev, m.key] : prev.filter(x => x !== m.key))} />
                  {m.label}
                </label>
              ))}
            </div>
          </div>
          <div>
            <label className="text-xs text-slate-500 block mb-1">Databases</label>
            <div className="flex gap-3 py-1.5">
              {PATHWAY_DATABASES.map(d => (
                <label key={d.key} className="flex items-center gap-1.5 text-sm text-slate-600 cursor-pointer">
                  <input type="checkbox" className="accent-indigo-600" checked={databases.includes(d.key)}
                    onChange={e => setDatabases(prev => e.target.checked ? [...prev, d.key] : prev.filter(x => x !== d.key))} />
                  {d.label}
                </label>
              ))}
            </div>
          </div>
          <div>
            <label className="text-xs text-slate-500 block mb-1">Gene list source</label>
            <div className="flex rounded overflow-hidden border border-slate-300 text-sm">
              {(['session', 'paste', 'upload'] as const).map(m => (
                <button key={m} onClick={() => setCsvInput(m)}
                  className={`px-3 py-1.5 ${csvInput === m ? 'bg-indigo-600 text-white' : 'bg-white text-slate-600 hover:bg-slate-50'}`}>
                  {m === 'session' ? 'From DGE' : m === 'paste' ? 'Paste CSV' : 'Upload CSV'}
                </button>
              ))}
            </div>
          </div>
        </div>

        {databases.includes('MSIGDB') && (() => {
          // Auto-detect resolves server-side, so offer the union (human + mouse-only) — the
          // R script ignores collections that don't exist for the detected species.
          const cols = species === 'auto'
            ? [...new Set([...MSIGDB_COLLECTIONS.hsa, ...MSIGDB_COLLECTIONS.mmu])]
            : MSIGDB_COLLECTIONS[species]
          return (
            <div>
              <label className="text-xs text-slate-500 block mb-1">
                MSigDB collections
                <button onClick={() => setMsigdbCols(cols)}
                  className="ml-2 text-indigo-500 hover:underline">all</button>
                <button onClick={() => setMsigdbCols([])}
                  className="ml-1 text-indigo-500 hover:underline">none</button>
              </label>
              <div className="flex flex-wrap gap-x-3 gap-y-1">
                {cols.map(c => (
                  <label key={c} className="flex items-center gap-1.5 text-sm text-slate-600 cursor-pointer"
                    title={MSIGDB_CAT_LABEL[c] ?? c}>
                    <input type="checkbox" className="accent-indigo-600" checked={msigdbCols.includes(c)}
                      onChange={e => setMsigdbCols(prev => e.target.checked ? [...prev, c] : prev.filter(x => x !== c))} />
                    {MSIGDB_CAT_LABEL[c] ?? c}
                  </label>
                ))}
              </div>
            </div>
          )
        })()}

        {csvInput === 'session' ? (
          <div className="space-y-2">
            {conditionsDgeResults.length === 0 ? (
              <p className="text-xs text-slate-400 bg-slate-50 rounded p-3 border border-slate-200">
                No DGE — Conditions results yet. Run a DGE analysis in the <strong>DGE — Conditions</strong> tab first — results will appear here automatically.
              </p>
            ) : (
              <div className="space-y-2">
                {conditionsDgeResults.map((r, i) => (
                  <label key={r.cache_key} className={`flex items-start gap-3 p-3 rounded-lg border cursor-pointer transition-colors
                    ${selectedSaved === i ? 'border-indigo-400 bg-indigo-50' : 'border-slate-200 hover:border-slate-300 bg-white'}`}>
                    <input type="radio" name="saved-dge" checked={selectedSaved === i}
                      onChange={() => setSelectedSaved(i)} className="mt-0.5 accent-indigo-600" />
                    <div>
                      <div className="text-sm font-medium text-slate-700">
                        {r.source_label} — {r.subset_by && `[${r.subset_by} ∈ ${r.subset_values}] `}{r.group_by}: {r.ident1 || '(all)'} vs {r.ident2 || 'others'}
                      </div>
                      <div className="text-xs text-slate-400 mt-0.5">
                        {r.n_markers.toLocaleString()} genes ({r.n_significant.toLocaleString()} significant) ·
                        {' '}{r.assay}/{r.slot} · {r.test_use} · {new Date(r.created_at).toLocaleString()}
                      </div>
                    </div>
                  </label>
                ))}
              </div>
            )}
          </div>
        ) : csvInput === 'paste' ? (
          <textarea value={pastedGenes} onChange={e => setPastedGenes(e.target.value)}
            rows={6} placeholder={"gene,pval,logFC,padj\nCD3E,0.001,2.1,0.01\nFOXP3,0.005,-1.3,0.04"}
            className="w-full border border-slate-300 rounded px-3 py-2 text-xs font-mono focus:outline-none focus:ring-1 focus:ring-indigo-400" />
        ) : (
          <div>
            <input type="file" accept=".csv,.txt" onChange={e => setUploadedFile(e.target.files?.[0] ?? null)}
              className="text-sm text-slate-600" />
            {uploadedFile && <span className="text-xs text-slate-400 ml-2">{uploadedFile.name}</span>}
          </div>
        )}

        <div className="flex items-center gap-3">
          <button onClick={handleRun} disabled={status === 'running'}
            className="px-5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium rounded-lg disabled:opacity-50 disabled:cursor-not-allowed transition-colors">
            {status === 'running' ? 'Running… (polling every 5 s)' : 'Run Pathway Analysis'}
          </button>
          {status === 'running' && taskId && (
            <button onClick={async () => {
              try { await cancelPathwayAnalysis(taskId) } catch {}
              clearInterval(pollRef.current!)
              setStatus('idle')
              setLog(prev => prev + '\n[Cancelled by user]')
            }}
              className="px-4 py-2 border border-red-300 text-red-600 text-sm font-medium rounded-lg hover:bg-red-50 transition-colors">
              Cancel
            </button>
          )}
        </div>

        {(status === 'running' || (status === 'done' && log) || (status === 'error' && log)) && (
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-slate-600">R log</span>
              {status === 'running' && (
                <span className="text-xs text-amber-600 animate-pulse">● running…</span>
              )}
              {status === 'done' && <span className="text-xs text-green-600">✓ done</span>}
              {status === 'error' && <span className="text-xs text-red-600">✗ error</span>}
            </div>
            <pre ref={logRef}
              className="text-xs font-mono bg-slate-900 text-slate-100 rounded-lg p-3 overflow-auto max-h-48 whitespace-pre-wrap leading-relaxed">
              {log || '(waiting for output…)'}
            </pre>
          </div>
        )}
        {status === 'error' && error && !log && (
          <p className="text-xs text-red-600 bg-red-50 rounded p-2 font-mono whitespace-pre-wrap">{error}</p>
        )}
        {cacheNote && status !== 'running' && <p className="text-xs text-slate-500 font-mono">{cacheNote}</p>}
      </div>

      <div className="bg-white rounded-lg border border-slate-200 overflow-hidden">
        <button onClick={() => setShowCache(v => !v)}
          className="w-full flex items-center justify-between px-4 py-3 text-sm font-medium text-slate-700 hover:bg-slate-50">
          <span>Cached results{cacheList.length > 0 ? ` (${cacheList.length})` : ''}</span>
          <span className="text-slate-400">{showCache ? '▲' : '▼'}</span>
        </button>
        {showCache && (
          <div className="border-t border-slate-200">
            {cacheList.length === 0 ? (
              <p className="px-4 py-3 text-xs text-slate-400 italic">
                No cached pathway runs yet for this data — run the analysis above to create one.
              </p>
            ) : (
              <div className="divide-y divide-slate-100">
                {cacheList.map(entry => (
                  <div key={entry.cache_key}
                    className={`flex flex-wrap items-center gap-x-4 gap-y-1.5 px-4 py-2.5 text-xs ${loadedCacheKey === entry.cache_key ? 'bg-indigo-50' : ''}`}>
                    <span className="font-medium text-slate-700 truncate max-w-[320px]" title={entry.gene_source ?? entry.source_label}>
                      {entry.gene_source || entry.source_label}
                    </span>
                    <span className="text-slate-500">{entry.n_genes.toLocaleString()} genes</span>
                    <span className="text-slate-500">{entry.methods.join(' + ')}</span>
                    <span className="text-slate-500">
                      {entry.databases.map(d => d === 'MSIGDB' && entry.msigdb_collections.length
                        ? `MSigDB (${entry.msigdb_collections.join(', ')})` : d).join(', ')}
                    </span>
                    <span className="text-slate-500">p ≤ {entry.pval_cutoff}</span>
                    <span className="text-slate-400">({entry.species})</span>
                    <span className="text-slate-500">{entry.n_tables} result table{entry.n_tables === 1 ? '' : 's'}</span>
                    <span className="text-slate-400">{new Date(entry.created_at).toLocaleString()}</span>
                    <button onClick={() => loadCachedEntry(entry)} disabled={status === 'running' || deletingKey === entry.cache_key}
                      className="ml-auto text-indigo-600 hover:underline font-medium disabled:opacity-50">
                      {loadedCacheKey === entry.cache_key ? 'Loaded' : 'Load'}
                    </button>
                    <button onClick={() => deleteCachedEntry(entry)} disabled={status === 'running' || deletingKey === entry.cache_key}
                      className="text-slate-400 hover:text-red-500 font-medium disabled:opacity-50">
                      {deletingKey === entry.cache_key ? 'Deleting…' : 'Delete'}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Results */}
      {status === 'done' && results && (
        <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-3">
          <h3 className="font-semibold text-slate-700">Results</h3>

          <PathwayGlobalSearch results={results}
            onOpen={(key, term) => { setActiveMethod(key); setFocusTerm(term) }} />

          <PathwayOverviewGrid results={results} active={activeMethod}
            onSelect={key => { setActiveMethod(key); setFocusTerm('') }} />

          {activeMethod && results[activeMethod] && (
            <div className="space-y-4 border-t border-slate-200 pt-4">
              <h4 className="text-sm font-semibold text-slate-700">{pathwayLabel(activeMethod)}</h4>
              <PathwayMethodExplanation methodKey={activeMethod} rows={results[activeMethod]} />
              <PathwayResultView key={`${activeMethod}|${focusTerm}`} rows={results[activeMethod]}
                label={pathwayLabel(activeMethod)} initialKeyword={focusTerm} />
            </div>
          )}
        </div>
      )}
    </div>
  )
}
const PathwayTabMemo = memo(PathwayTab)

// ── CellChat tab ───────────────────────────────────────────────────────────────
function CellChatTab({ meta, sessionId }: { meta: SeuratMeta; sessionId: string }) {
  const reductions = Object.keys(meta.reductions)
  const clusterCols = Object.keys(meta.metadata)

  const [sampleId,       setSampleId]       = useState('ALL')
  const [filter10cells,  setFilter10cells]  = useState('NoFilter')
  const [reductionName,  setReductionName]  = useState(reductions[0] ?? 'umap')
  const [clusterName,    setClusterName]    = useState(clusterCols[0] ?? 'seurat_clusters')
  const detectedSpec = useMemo(() => {
    const sample = (meta.genes ?? []).slice(0, 200).filter((g: string) => g.length >= 3)
    if (!sample.length) return 'Human'
    const pctUpper = sample.filter((g: string) => g === g.toUpperCase()).length / sample.length
    return pctUpper > 0.5 ? 'Human' : 'Mouse'
  }, [meta.genes])
  const [inputSpec, setInputSpec] = useState(detectedSpec)
  const [taskId,         setTaskId]         = useState<string | null>(null)
  const [status,         setStatus]         = useState<'idle' | 'running' | 'done' | 'error'>('idle')
  const [reportUrl,      setReportUrl]      = useState<string | null>(null)
  const [error,          setError]          = useState<string | null>(null)
  const [log,            setLog]            = useState('')
  const logRef = useRef<HTMLPreElement>(null)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [log])

  useEffect(() => {
    if (!taskId || status !== 'running') return
    pollRef.current = setInterval(async () => {
      try {
        const res = await getCellChatStatus(taskId)
        if (res.log) setLog(res.log)
        if (res.status === 'done') {
          clearInterval(pollRef.current!)
          setStatus('done')
          setReportUrl(res.report_url ?? null)
        } else if (res.status === 'error') {
          clearInterval(pollRef.current!)
          setStatus('error')
          setError(res.error ?? 'Unknown error')
        } else if ((res.status as string) === 'cancelled') {
          clearInterval(pollRef.current!)
          setStatus('idle')
        }
      } catch {}
    }, 8000)
    return () => { if (pollRef.current) clearInterval(pollRef.current) }
  }, [taskId, status])

  async function handleRun() {
    setStatus('running')
    setReportUrl(null)
    setError(null)
    setLog('')
    try {
      const { task_id } = await startCellChat({
        session_id: sessionId,
        sample_id: sampleId || 'ALL',
        filter10cells,
        reduction_name: reductionName,
        cluster_name: clusterName,
        input_spec: inputSpec,
      })
      setTaskId(task_id)
      toast.success('CellChat analysis started — this may take 15–60 minutes')
    } catch (e: any) {
      setStatus('error')
      setError(e.response?.data?.detail ?? String(e))
    }
  }

  return (
    <div className="p-4 space-y-4">
      <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-4">
        <h3 className="font-semibold text-slate-700">CellChat Analysis</h3>
        <p className="text-xs text-slate-400">
          Runs CellChat cell-cell communication analysis on the loaded Seurat object and renders an HTML report.
          Results are cached — re-running with the same parameters is fast.
        </p>

        <div className="grid grid-cols-2 gap-4 md:grid-cols-3">
          <div>
            <label className="text-xs text-slate-500 block mb-1">Sample ID <span className="text-slate-400">(leave "ALL" to use all cells)</span></label>
            <input value={sampleId} onChange={e => setSampleId(e.target.value)}
              placeholder="ALL"
              className="border border-slate-300 rounded px-3 py-1.5 text-sm w-full focus:outline-none focus:ring-1 focus:ring-indigo-400" />
          </div>

          <div>
            <label className="text-xs text-slate-500 block mb-1">Filter &lt;10 cells per cluster</label>
            <select value={filter10cells} onChange={e => setFilter10cells(e.target.value)}
              className="border border-slate-300 rounded px-3 py-1.5 text-sm w-full">
              <option value="NoFilter">No filter</option>
              <option value="Filter10">Filter (&lt;10 cells)</option>
            </select>
          </div>

          <div>
            <label className="text-xs text-slate-500 block mb-1">
              Species
              <span className="ml-1 text-slate-400 font-normal">(auto-detected: {detectedSpec})</span>
            </label>
            <select value={inputSpec} onChange={e => setInputSpec(e.target.value)}
              className="border border-slate-300 rounded px-3 py-1.5 text-sm w-full">
              <option value="Human">Human</option>
              <option value="Mouse">Mouse</option>
            </select>
          </div>

          <div>
            <label className="text-xs text-slate-500 block mb-1">Reduction (UMAP)</label>
            <select value={reductionName} onChange={e => setReductionName(e.target.value)}
              className="border border-slate-300 rounded px-3 py-1.5 text-sm w-full">
              {reductions.map(r => <option key={r} value={r}>{r}</option>)}
            </select>
          </div>

          <div>
            <label className="text-xs text-slate-500 block mb-1">Cluster column</label>
            <select value={clusterName} onChange={e => setClusterName(e.target.value)}
              className="border border-slate-300 rounded px-3 py-1.5 text-sm w-full">
              {clusterCols.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <button onClick={handleRun} disabled={status === 'running'}
            className="px-5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium rounded-lg disabled:opacity-50 disabled:cursor-not-allowed transition-colors">
            {status === 'running' ? 'Running… (polling every 8 s)' : 'Run CellChat Analysis'}
          </button>
          {status === 'running' && taskId && (
            <button onClick={async () => {
              try { await cancelCellChat(taskId) } catch {}
              clearInterval(pollRef.current!)
              setStatus('idle')
              setLog(prev => prev + '\n[Cancelled by user]')
            }}
              className="px-4 py-2 border border-red-300 text-red-600 text-sm font-medium rounded-lg hover:bg-red-50 transition-colors">
              Cancel
            </button>
          )}
        </div>

        {(status === 'running' || status === 'done' || (status === 'error' && log)) && (
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-slate-600">R log</span>
              {status === 'running' && (
                <span className="text-xs text-amber-600 animate-pulse">● running</span>
              )}
              {status === 'done' && <span className="text-xs text-green-600">✓ done</span>}
              {status === 'error' && <span className="text-xs text-red-600">✗ error</span>}
            </div>
            <pre ref={logRef}
              className="bg-slate-900 text-green-300 text-xs rounded-lg p-3 overflow-auto max-h-64 font-mono whitespace-pre-wrap">
              {log || '(waiting for output…)'}
            </pre>
          </div>
        )}
        {status === 'error' && error && !log && (
          <p className="text-xs text-red-600 bg-red-50 rounded p-2 font-mono whitespace-pre-wrap">{error}</p>
        )}
      </div>

      {status === 'done' && reportUrl && taskId && (
        <div className="flex items-center gap-3 p-4 bg-green-50 border border-green-200 rounded-xl">
          <span className="text-sm text-green-700 font-medium">✓ CellChat report ready</span>
          <button
            onClick={async () => {
              const blob = await fetchCellChatReport(taskId)
              const url = URL.createObjectURL(blob)
              const a = document.createElement('a'); a.href = url; a.download = 'CellChat_report.html'; a.click()
              URL.revokeObjectURL(url)
            }}
            className="px-3 py-1.5 text-xs border border-slate-300 rounded hover:bg-slate-100 text-slate-600">
            ↓ Download HTML
          </button>
          <button
            onClick={async () => {
              const blob = await fetchCellChatReport(taskId)
              const url = URL.createObjectURL(blob)
              window.open(url, '_blank', 'noopener,noreferrer')
            }}
            className="px-3 py-1.5 text-xs bg-indigo-600 hover:bg-indigo-700 text-white rounded">
            Open in new tab ↗
          </button>
        </div>
      )}
    </div>
  )
}
const CellChatTabMemo = memo(CellChatTab)

// ── Upload screen ──────────────────────────────────────────────────────────────
function UploadScreen({ onLoad }: { onLoad: (m: SeuratMeta) => void }) {
  type Source = 'local' | 'remote' | 'datahub'
  const [source, setSource] = useState<Source>(() => {
    try {
      const v = sessionStorage.getItem('explore-source')
      return v === 'remote' || v === 'datahub' ? v : 'local'
    } catch { return 'local' }
  })
  const [remoteTarget, setRemoteTarget] = useState<DatahubS3Target | null>(null)
  function pickSource(s: Source) {
    setSource(s)
    if (s !== 'remote') setRemoteTarget(null)
    try { sessionStorage.setItem('explore-source', s) } catch { /* ignore */ }
  }
  function openInRemote(t: DatahubS3Target) {
    setRemoteTarget(t)
    setSource('remote')
    try { sessionStorage.setItem('explore-source', 'remote') } catch { /* ignore */ }
  }
  return (
    <div className="flex items-center justify-center h-full min-h-[60vh]">
      <div className="space-y-6 w-full max-w-xl">
        <div className="text-center">
          <h2 className="text-2xl font-semibold text-slate-700">Interactive data analysis</h2>
          <p className="text-slate-400 mt-2">Load a Seurat .rds object to start</p>
        </div>

        <div className="flex rounded-lg border border-slate-200 bg-slate-50 p-1 text-sm">
          {([['local', 'Upload / presets'], ['remote', 'Remote storage (Coscine / S3)'], ['datahub', 'DATA HUB']] as const).map(([k, label]) => (
            <button key={k} onClick={() => pickSource(k)}
              className={`flex-1 rounded-md px-3 py-1.5 font-medium transition-colors ${source === k ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-500 hover:text-slate-700'}`}>
              {label}
            </button>
          ))}
        </div>

        {source === 'local' && <LocalSourcePanel onLoad={onLoad} />}
        {source === 'remote' && (
          <RemoteSourcePanel key={remoteTarget ? `${remoteTarget.bucket}/${remoteTarget.path}` : 'manual'}
            onLoad={onLoad} target={remoteTarget} />
        )}
        {source === 'datahub' && <DatahubSourcePanel onOpenS3={openInRemote} />}
      </div>
    </div>
  )
}

// ── Remote S3 storage (Coscine RDS-S3, any S3-compatible endpoint) ─────────────
const REMOTE_CREDS_KEY = 'explore-remote-creds'
const EMPTY_CREDS: RemoteCreds = { endpoint: 'https://global.datastorage.nrw', bucket: '', access_key: '', secret_key: '' }

function readSavedCreds(): { creds: RemoteCreds; remember: boolean } {
  try {
    const local = localStorage.getItem(REMOTE_CREDS_KEY)
    if (local) return { creds: { ...EMPTY_CREDS, ...JSON.parse(local) }, remember: true }
    const sess = sessionStorage.getItem(REMOTE_CREDS_KEY)
    if (sess) return { creds: { ...EMPTY_CREDS, ...JSON.parse(sess) }, remember: false }
  } catch { /* ignore */ }
  return { creds: EMPTY_CREDS, remember: false }
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`
  return `${(n / 1024 ** 3).toFixed(2)} GB`
}

// Folder to open and file to highlight for a DATA HUB S3 location path.
function splitS3Path(path: string): { folder: string; file: string | null } {
  const p = path.replace(/^\/+/, '')
  if (!p) return { folder: '', file: null }
  if (p.endsWith('/')) return { folder: p, file: null }
  const name = p.split('/').pop() ?? ''
  if (name.includes('.')) return { folder: p.slice(0, p.length - name.length), file: p }
  return { folder: p + '/', file: null }
}

function RemoteSourcePanel({ onLoad, target }: { onLoad: (m: SeuratMeta) => void; target?: DatahubS3Target | null }) {
  const saved = useMemo(readSavedCreds, [])
  // Coming from DATA HUB: take endpoint + bucket from the location, and keep the
  // saved keys only if they were saved for that same bucket.
  const initial = useMemo<RemoteCreds>(() => {
    if (!target) return saved.creds
    const same = saved.creds.bucket === target.bucket && saved.creds.endpoint.replace(/:443\/?$|\/$/, '') === target.endpoint
    return same ? saved.creds : { endpoint: target.endpoint, bucket: target.bucket, access_key: '', secret_key: '' }
  }, [target, saved])
  const start = useMemo(() => splitS3Path(target?.path ?? ''), [target])
  const [creds, setCreds] = useState<RemoteCreds>(initial)
  const [remember, setRemember] = useState(saved.remember)
  const [showSecret, setShowSecret] = useState(false)
  const [listing, setListing] = useState<RemoteListing | null>(null)
  const [connected, setConnected] = useState<RemoteCreds | null>(null)
  const [browsing, setBrowsing] = useState(false)
  const [taskId, setTaskId] = useState<string | null>(null)
  const [progress, setProgress] = useState<RemoteLoadStatus | null>(null)
  const onLoadRef = useRef(onLoad)
  onLoadRef.current = onLoad

  const complete = creds.endpoint.trim() && creds.bucket.trim() && creds.access_key.trim() && creds.secret_key.trim()

  function persist(c: RemoteCreds, rem: boolean) {
    try {
      if (rem) { localStorage.setItem(REMOTE_CREDS_KEY, JSON.stringify(c)); sessionStorage.removeItem(REMOTE_CREDS_KEY) }
      else { sessionStorage.setItem(REMOTE_CREDS_KEY, JSON.stringify(c)); localStorage.removeItem(REMOTE_CREDS_KEY) }
    } catch { /* ignore */ }
  }

  function forget() {
    try { localStorage.removeItem(REMOTE_CREDS_KEY); sessionStorage.removeItem(REMOTE_CREDS_KEY) } catch { /* ignore */ }
    setCreds(EMPTY_CREDS); setRemember(false); setListing(null); setConnected(null)
  }

  async function browse(prefix: string, c: RemoteCreds = connected ?? creds) {
    setBrowsing(true)
    try {
      const l = await listRemote(c, prefix)
      setListing(l)
      setConnected(c)
      persist(c, remember)
    } catch (e: any) {
      toast.error(e.response?.data?.detail || 'Could not list the bucket')
    } finally { setBrowsing(false) }
  }

  // Arriving from DATA HUB with keys already saved for this bucket: go straight in.
  useEffect(() => {
    if (target && initial.access_key && initial.secret_key) browse(start.folder, initial)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Poll the download / read task.
  useEffect(() => {
    if (!taskId) return
    let stopped = false
    const tick = async () => {
      try {
        const st = await getRemoteLoadStatus(taskId)
        if (stopped) return
        setProgress(st)
        if (st.status === 'done' && st.result) {
          setTaskId(null)
          toast.success('Object loaded!')
          onLoadRef.current(st.result)
          return
        }
        if (st.status === 'error' || st.status === 'cancelled') {
          setTaskId(null)
          if (st.status === 'error') toast.error(st.error || 'Loading failed')
          return
        }
        setTimeout(tick, 1000)
      } catch (e: any) {
        if (stopped) return
        setTaskId(null)
        toast.error(e.response?.data?.detail || 'Lost track of the download')
      }
    }
    tick()
    return () => { stopped = true }
  }, [taskId])

  async function loadFile(key: string) {
    if (!connected) return
    try {
      setProgress(null)
      const { task_id } = await startRemoteLoad(connected, key)
      setTaskId(task_id)
    } catch (e: any) {
      toast.error(e.response?.data?.detail || 'Could not start loading')
    }
  }

  const busy = browsing || taskId !== null
  const crumbs = listing ? listing.prefix.split('/').filter(Boolean) : []
  const input = 'w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-400 bg-white disabled:opacity-50'

  return (
    <div className="space-y-4">
      {!connected ? (
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (complete) browse(start.folder, creds) }}>
          {target && (
            <div className="rounded-lg border border-indigo-100 bg-indigo-50 px-3 py-2 text-xs text-indigo-800">
              From DATA HUB: <span className="font-mono break-all">{target.bucket}/{target.path}</span>
              {target.guessed && <span className="block mt-1 text-amber-700">The location didn't name an S3 endpoint, so the default is filled in. Change it if your resource lives elsewhere.</span>}
              <span className="block mt-1">Enter the read keys for this bucket to browse it.</span>
            </div>
          )}
          <p className="text-xs text-slate-500">
            For a Coscine resource, the endpoint, bucket name and keys are on the resource's settings page.
            Use the <b>read</b> key pair; BioInfoLab never writes to remote storage.
          </p>
          <label className="block text-xs font-medium text-slate-600">Endpoint
            <input className={input + ' mt-1'} value={creds.endpoint} disabled={busy}
              onChange={(e) => setCreds({ ...creds, endpoint: e.target.value })} placeholder="https://global.datastorage.nrw" />
          </label>
          <label className="block text-xs font-medium text-slate-600">Bucket name
            <input className={input + ' mt-1 font-mono'} value={creds.bucket} disabled={busy}
              onChange={(e) => setCreds({ ...creds, bucket: e.target.value })} placeholder="cc010390-…" />
          </label>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block text-xs font-medium text-slate-600">Access key
              <input className={input + ' mt-1 font-mono'} value={creds.access_key} disabled={busy} autoComplete="off"
                onChange={(e) => setCreds({ ...creds, access_key: e.target.value })} />
            </label>
            <label className="block text-xs font-medium text-slate-600">Secret key
              <div className="relative mt-1">
                <input className={input + ' font-mono pr-14'} type={showSecret ? 'text' : 'password'} value={creds.secret_key}
                  disabled={busy} autoComplete="off" onChange={(e) => setCreds({ ...creds, secret_key: e.target.value })} />
                <button type="button" onClick={() => setShowSecret(!showSecret)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-slate-400 hover:text-slate-600">
                  {showSecret ? 'Hide' : 'Show'}
                </button>
              </div>
            </label>
          </div>
          <div className="flex items-center justify-between gap-3">
            <label className="flex items-center gap-2 text-xs text-slate-500">
              <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
              Remember on this browser
            </label>
            <button type="submit" disabled={!complete || busy}
              className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium rounded-lg disabled:opacity-40 disabled:cursor-not-allowed transition-colors">
              {browsing ? 'Connecting…' : 'Connect'}
            </button>
          </div>
        </form>
      ) : (
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="truncate text-slate-500" title={`${connected.endpoint} · ${connected.bucket}`}>
              Connected to <span className="font-mono text-slate-700">{connected.bucket}</span>
            </span>
            <div className="flex shrink-0 gap-3">
              <button disabled={busy} onClick={() => { setConnected(null); setListing(null) }} className="text-indigo-600 hover:underline disabled:opacity-40">Change</button>
              <button disabled={busy} onClick={forget} className="text-slate-400 hover:text-red-600 disabled:opacity-40">Forget keys</button>
            </div>
          </div>

          {/* Breadcrumbs */}
          <div className="flex flex-wrap items-center gap-1 text-sm">
            <button disabled={busy} onClick={() => browse('')} className="text-indigo-600 hover:underline disabled:opacity-50">bucket</button>
            {crumbs.map((c, i) => (
              <span key={i} className="flex items-center gap-1">
                <span className="text-slate-300">/</span>
                <button disabled={busy} onClick={() => browse(crumbs.slice(0, i + 1).join('/') + '/')}
                  className="text-indigo-600 hover:underline disabled:opacity-50">{c}</button>
              </span>
            ))}
            {browsing && <span className="ml-2 text-xs text-slate-400 animate-pulse">loading…</span>}
          </div>

          <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 max-h-80 overflow-y-auto bg-white">
            {listing && listing.folders.length === 0 && listing.files.length === 0 && (
              <p className="px-3 py-6 text-center text-sm text-slate-400">This folder is empty.</p>
            )}
            {listing?.folders.map((f) => (
              <button key={f.prefix} disabled={busy} onClick={() => browse(f.prefix)}
                className="w-full flex items-center gap-2 px-3 py-2 text-left text-sm hover:bg-slate-50 disabled:opacity-50">
                <span>📁</span><span className="truncate">{f.name}</span>
              </button>
            ))}
            {listing?.files.map((f) => {
              const isRds = f.name.toLowerCase().endsWith('.rds')
              return (
                <div key={f.key} className={`flex items-center gap-2 px-3 py-2 text-sm ${isRds ? '' : 'text-slate-400'} ${f.key === start.file ? 'bg-amber-50' : ''}`}>
                  <span>{isRds ? '🧬' : '📄'}</span>
                  <span className="flex-1 truncate" title={f.key}>{f.name}</span>
                  <span className="shrink-0 text-xs text-slate-400">{fmtBytes(f.size)}</span>
                  {isRds && (
                    <button disabled={busy} onClick={() => loadFile(f.key)}
                      className="shrink-0 px-3 py-1 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium rounded disabled:opacity-40">
                      Load
                    </button>
                  )}
                </div>
              )
            })}
          </div>
          {listing?.truncated && <p className="text-xs text-amber-600">Only the first 5000 entries are shown.</p>}

          {taskId && (
            <div className="rounded-lg border border-indigo-100 bg-indigo-50 p-3 space-y-2">
              <div className="flex items-center justify-between text-xs text-indigo-800">
                <span className="truncate">
                  {progress?.phase === 'reading'
                    ? (progress.from_cache ? 'Already downloaded. Reading Seurat object…' : 'Reading Seurat object…')
                    : `Downloading ${progress?.key.split('/').pop() ?? ''}…`}
                </span>
                {progress?.phase !== 'reading' && (
                  <button onClick={() => taskId && cancelRemoteLoad(taskId)} className="shrink-0 ml-2 text-indigo-600 hover:text-red-600">Cancel</button>
                )}
              </div>
              {progress?.phase !== 'reading' ? (
                <>
                  <div className="h-2 rounded bg-indigo-100 overflow-hidden">
                    <div className="h-full bg-indigo-500 transition-all"
                      style={{ width: `${progress?.bytes_total ? Math.min(100, (100 * progress.bytes_done) / progress.bytes_total) : 0}%` }} />
                  </div>
                  <p className="text-xs text-indigo-700">
                    {fmtBytes(progress?.bytes_done ?? 0)}{progress?.bytes_total ? ` of ${fmtBytes(progress.bytes_total)}` : ''}
                  </p>
                </>
              ) : (
                <p className="text-xs text-indigo-700 animate-pulse">This can take a minute for large objects.</p>
              )}
            </div>
          )}
          <p className="text-xs text-slate-400">
            A loaded file is copied to the server once and reused on later loads, as long as it hasn't changed remotely.
          </p>
        </div>
      )}
    </div>
  )
}

// ── DATA HUB catalog browser ──────────────────────────────────────────────────
const DATAHUB_KEY = 'explore-datahub'

function DatahubSourcePanel({ onOpenS3 }: { onOpenS3: (t: DatahubS3Target) => void }) {
  const saved = useMemo(() => {
    try {
      const v = localStorage.getItem(DATAHUB_KEY) ?? sessionStorage.getItem(DATAHUB_KEY)
      if (v) return { ...JSON.parse(v), remember: localStorage.getItem(DATAHUB_KEY) !== null }
    } catch { /* ignore */ }
    return { project_id: '', id_kind: 'public', token: '', remember: false }
  }, [])
  const [projectId, setProjectId] = useState<string>(saved.project_id ?? '')
  const [idKind, setIdKind] = useState<'public' | 'config'>(saved.id_kind === 'config' ? 'config' : 'public')
  const [token, setToken] = useState<string>(saved.token ?? '')
  const [remember, setRemember] = useState<boolean>(!!saved.remember)
  const [data, setData] = useState<DatahubProducts | null>(null)
  const [loading, setLoading] = useState(false)
  const [search, setSearch] = useState('')
  const [domain, setDomain] = useState('')
  const [access, setAccess] = useState('')
  const [onlyS3, setOnlyS3] = useState(false)
  const [open, setOpen] = useState<string | null>(null)

  async function fetchProducts() {
    if (!projectId.trim()) return
    setLoading(true)
    try {
      const d = await listDatahubProducts(projectId.trim(), idKind, token.trim() || undefined)
      setData(d); setOpen(null)
      try {
        const v = JSON.stringify({ project_id: projectId.trim(), id_kind: idKind, token: token.trim() })
        if (remember) { localStorage.setItem(DATAHUB_KEY, v); sessionStorage.removeItem(DATAHUB_KEY) }
        else { sessionStorage.setItem(DATAHUB_KEY, v); localStorage.removeItem(DATAHUB_KEY) }
      } catch { /* ignore */ }
    } catch (e: any) {
      toast.error(e.response?.data?.detail || 'Could not reach DATA HUB')
    } finally { setLoading(false) }
  }

  const products = data?.products ?? []
  const domains = useMemo(() => [...new Set(products.map((p) => p.domain).filter(Boolean))].sort(), [products])
  const accesses = useMemo(() => [...new Set(products.map((p) => p.access).filter(Boolean))].sort(), [products])
  const shown = useMemo(() => {
    const q = search.trim().toLowerCase()
    return products.filter((p) =>
      (!domain || p.domain === domain) &&
      (!access || p.access === access) &&
      (!onlyS3 || p.locations.some((l) => l.s3)) &&
      (!q || [p.name, p.description, p.format, p.modality, p.registry_id, p.id, ...p.keywords].join(' ').toLowerCase().includes(q)))
  }, [products, search, domain, access, onlyS3])

  const input = 'w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-400 bg-white disabled:opacity-50'
  const accessColour = (a: string) =>
    a === 'Open' ? 'bg-emerald-50 text-emerald-700' : a === 'Controlled' ? 'bg-amber-50 text-amber-700' : 'bg-slate-100 text-slate-600'

  return (
    <div className="space-y-4">
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); fetchProducts() }}>
        <p className="text-xs text-slate-500">
          Browse the data products a project registered in DATA HUB. DATA HUB holds the metadata only;
          products with a Coscine / S3 location open in the remote storage browser, where you enter the read keys.
        </p>
        <div className="flex gap-2">
          <select value={idKind} onChange={(e) => setIdKind(e.target.value as 'public' | 'config')} disabled={loading}
            className="border border-slate-200 rounded-lg px-2 py-2 text-sm bg-white disabled:opacity-50">
            <option value="public">Public ID</option>
            <option value="config">Config ID</option>
          </select>
          <input className={input + ' font-mono'} value={projectId} onChange={(e) => setProjectId(e.target.value)}
            placeholder="Project ID" disabled={loading} />
        </div>
        <label className="block text-xs font-medium text-slate-600">Token <span className="font-normal text-slate-400">(optional; reading products normally needs none)</span>
          <input className={input + ' mt-1 font-mono'} type="password" value={token} autoComplete="off"
            onChange={(e) => setToken(e.target.value)} disabled={loading} />
        </label>
        <div className="flex items-center justify-between gap-3">
          <label className="flex items-center gap-2 text-xs text-slate-500">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            Remember on this browser
          </label>
          <button type="submit" disabled={!projectId.trim() || loading}
            className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium rounded-lg disabled:opacity-40 disabled:cursor-not-allowed transition-colors">
            {loading ? 'Loading…' : data ? 'Refresh' : 'Browse'}
          </button>
        </div>
      </form>

      {data && (
        <div className="space-y-3">
          <div className="flex flex-wrap gap-2">
            <input className={input + ' flex-1 min-w-[10rem]'} placeholder="Search name, format, keywords…"
              value={search} onChange={(e) => setSearch(e.target.value)} />
            {domains.length > 0 && (
              <select value={domain} onChange={(e) => setDomain(e.target.value)} className="border border-slate-200 rounded-lg px-2 py-2 text-sm bg-white">
                <option value="">All domains</option>
                {domains.map((d) => <option key={d} value={d}>{d}</option>)}
              </select>
            )}
            {accesses.length > 0 && (
              <select value={access} onChange={(e) => setAccess(e.target.value)} className="border border-slate-200 rounded-lg px-2 py-2 text-sm bg-white">
                <option value="">All access</option>
                {accesses.map((a) => <option key={a} value={a}>{a}</option>)}
              </select>
            )}
          </div>
          <div className="flex items-center justify-between text-xs text-slate-500">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={onlyS3} onChange={(e) => setOnlyS3(e.target.checked)} />
              Only products with a Coscine / S3 location
            </label>
            <span>{shown.length} of {data.count}</span>
          </div>

          <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 max-h-[28rem] overflow-y-auto bg-white">
            {shown.length === 0 && <p className="px-3 py-6 text-center text-sm text-slate-400">No matching data products.</p>}
            {shown.map((p) => {
              const isOpen = open === p.id
              const hasS3 = p.locations.some((l) => l.s3)
              return (
                <div key={p.id}>
                  <button onClick={() => setOpen(isOpen ? null : p.id)}
                    className="w-full flex items-start gap-2 px-3 py-2 text-left hover:bg-slate-50">
                    <span className="mt-0.5 text-slate-400 text-xs">{isOpen ? '▾' : '▸'}</span>
                    <span className="flex-1 min-w-0">
                      <span className="block text-sm font-medium text-slate-700 truncate">{p.name}</span>
                      <span className="block text-xs text-slate-400 truncate">
                        {[p.format, p.modality, p.size_gb != null ? `${p.size_gb} GB` : ''].filter(Boolean).join(' · ')}
                      </span>
                    </span>
                    {hasS3 && <span className="shrink-0 rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700">S3</span>}
                    {p.access && <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${accessColour(p.access)}`}>{p.access}</span>}
                  </button>
                  {isOpen && (
                    <div className="px-8 pb-3 space-y-3 text-xs text-slate-600">
                      {p.description && <p className="whitespace-pre-line">{p.description}</p>}
                      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
                        {([
                          ['ID', p.registry_id || p.id], ['Domain', p.domain], ['Status', p.status], ['Lifecycle', p.lifecycle],
                          ['Version', p.version], ['Records', p.records != null ? String(p.records) : ''], ['License', p.license],
                          ['Data steward', p.data_steward], ['Updated', p.updated], ['Access procedure', p.access_procedure],
                        ] as const).filter(([, v]) => v).map(([k, v]) => (
                          <Fragment key={k}><dt className="text-slate-400">{k}</dt><dd className="break-words">{v}</dd></Fragment>
                        ))}
                      </dl>
                      {p.keywords.length > 0 && (
                        <div className="flex flex-wrap gap-1">
                          {p.keywords.map((k) => <span key={k} className="rounded bg-slate-100 px-1.5 py-0.5">{k}</span>)}
                        </div>
                      )}
                      <div className="space-y-1.5">
                        <div className="font-medium text-slate-500">Locations</div>
                        {p.locations.length === 0 && <p className="text-slate-400">None registered.</p>}
                        {p.locations.map((l, i) => (
                          <div key={i} className="flex items-center gap-2 rounded border border-slate-100 px-2 py-1.5">
                            <span className="flex-1 min-w-0">
                              <span className="block text-slate-700 truncate">{l.label || l.type || 'Location'}</span>
                              {/^https?:\/\//i.test(l.url)
                                ? <a href={l.url} target="_blank" rel="noopener noreferrer" className="block truncate text-indigo-600 hover:underline">{l.url}</a>
                                : <span className="block truncate text-slate-400">{l.url}</span>}
                            </span>
                            {l.s3 ? (
                              <button onClick={() => onOpenS3(l.s3!)}
                                className="shrink-0 px-2.5 py-1 bg-indigo-600 hover:bg-indigo-700 text-white rounded font-medium">
                                Browse files
                              </button>
                            ) : (
                              <span className="shrink-0 text-slate-400" title="This location is not an S3 bucket, so BioInfoLab can't open it directly">web link</span>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

function LocalSourcePanel({ onLoad }: { onLoad: (m: SeuratMeta) => void }) {
  const [loading, setLoading] = useState(false)
  const [loadingPreset, setLoadingPreset] = useState<string | null>(null)

  const { data: presets = [] } = useQuery({
    queryKey: ['explore-presets'],
    queryFn: listPresets,
  })
  const [selectedProject, setSelectedProject] = useState<string>('')
  const [selectedFile, setSelectedFile] = useState<string>('')

  const onDrop = useCallback(async (files: File[]) => {
    if (!files[0]) return
    setLoading(true)
    const tid = toast.loading('Reading Seurat object… this may take a minute')
    try {
      const meta = await uploadRds(files[0])
      toast.success('Object loaded!', { id: tid })
      onLoad(meta)
    } catch (e: any) {
      toast.error(e.response?.data?.detail || 'Upload failed', { id: tid })
    } finally { setLoading(false) }
  }, [onLoad])

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop, accept: { 'application/octet-stream': ['.rds'] }, multiple: false, disabled: loading,
  })

  async function handleLoadPreset(project: string, filename: string) {
    setLoadingPreset(filename)
    const tid = toast.loading('Loading saved data… this may take a minute')
    try {
      const meta = await loadPreset(project, filename)
      toast.success('Object loaded!', { id: tid })
      onLoad(meta)
    } catch (e: any) {
      toast.error(e.response?.data?.detail || 'Failed to load preset', { id: tid })
    } finally { setLoadingPreset(null) }
  }

  const anyLoading = loading || loadingPreset !== null

  return (
      <div className="space-y-6">
        {/* Drop zone */}
        <div {...getRootProps()} className={`border-2 border-dashed rounded-xl p-10 text-center cursor-pointer transition-colors
          ${isDragActive ? 'border-indigo-400 bg-indigo-50' : 'border-slate-300 hover:border-indigo-300 hover:bg-slate-50'}
          ${anyLoading ? 'opacity-50 pointer-events-none' : ''}`}>
          <input {...getInputProps()} />
          <div className="text-slate-400 space-y-2">
            <div className="text-4xl">📂</div>
            <p className="font-medium">{isDragActive ? 'Drop it here' : 'Drag & drop a .rds file'}</p>
            <p className="text-sm">or click to browse</p>
          </div>
        </div>

        {loading && <p className="text-sm text-center text-slate-400 animate-pulse">Extracting object metadata…</p>}

        {/* Presets */}
        {presets.length > 0 && (
          <div>
            <div className="flex items-center gap-3 mb-3">
              <div className="flex-1 h-px bg-slate-200" />
              <span className="text-xs text-slate-400 font-medium uppercase tracking-wide">or load a saved preset</span>
              <div className="flex-1 h-px bg-slate-200" />
            </div>

            {/* Project dropdown */}
            <select
              value={selectedProject}
              onChange={(e) => { setSelectedProject(e.target.value); setSelectedFile('') }}
              disabled={anyLoading}
              className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-400 bg-white mb-3 disabled:opacity-50"
            >
              <option value="">— Select a project —</option>
              {presets.map((proj) => (
                <option key={proj.project} value={proj.project}>
                  📁 {proj.project} ({proj.files.length} file{proj.files.length !== 1 ? 's' : ''})
                </option>
              ))}
            </select>

            {/* File dropdown for selected project */}
            {selectedProject && (() => {
              const proj = presets.find((p) => p.project === selectedProject)
              if (!proj) return null
              const file = proj.files.find((f) => f.filename === selectedFile)
              return (
                <div className="flex gap-2">
                  <select
                    value={selectedFile}
                    onChange={(e) => setSelectedFile(e.target.value)}
                    disabled={anyLoading}
                    className="flex-1 border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-400 bg-white disabled:opacity-50"
                  >
                    <option value="">— Select a file —</option>
                    {proj.files.map((f) => (
                      <option key={f.filename} value={f.filename}>
                        {f.name} ({f.size_mb} MB)
                      </option>
                    ))}
                  </select>
                  <button
                    disabled={!selectedFile || anyLoading}
                    onClick={() => file && handleLoadPreset(proj.project, file.filename)}
                    className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium rounded-lg disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                  >
                    {loadingPreset ? 'Loading…' : 'Load'}
                  </button>
                  {file ? (
                    <a
                      href={presetDownloadUrl(proj.project, file.filename)}
                      download={file.filename}
                      title={`Download ${file.filename} (${file.size_mb} MB)`}
                      className="px-4 py-2 border border-indigo-200 text-indigo-700 hover:bg-indigo-50 text-sm font-medium rounded-lg transition-colors"
                    >
                      Download
                    </a>
                  ) : (
                    <button disabled
                      className="px-4 py-2 border border-slate-200 text-slate-400 text-sm font-medium rounded-lg opacity-40 cursor-not-allowed">
                      Download
                    </button>
                  )}
                </div>
              )
            })()}
          </div>
        )}

        {presets.length === 0 && (
          <p className="text-xs text-center text-slate-400">
            Place .rds files in <code className="bg-slate-100 px-1 rounded">data/explore/presets/&lt;project&gt;/</code> to enable quick-load.
          </p>
        )}
      </div>
  )
}

// ── Guide Tab ─────────────────────────────────────────────────────────────────
function GuideTab() {
  const sections = [
    {
      tab: 'Remote storage (Coscine / S3)',
      icon: '☁️',
      summary: 'Load a Seurat .rds file from an S3 bucket, such as a Coscine RDS-S3 resource, instead of uploading it.',
      details: [
        { label: 'Connect', text: 'On the start screen, pick "Remote storage (Coscine / S3)" and enter the endpoint, bucket name and the read access key and secret key from the Coscine resource settings.' },
        { label: 'Browse & load', text: 'Click folders to browse; click Load next to an .rds file. The server downloads it (progress bar, Cancel) and opens it like an upload.' },
        { label: 'Reuse', text: 'The file is copied to the server once. Loading it again reuses that copy, and earlier cached results, unless the remote file has changed.' },
        { label: 'Keys', text: 'Keys are never stored on the server. The browser keeps them for this tab, or permanently if you tick "Remember on this browser"; "Forget keys" clears them.' },
      ],
    },
    {
      tab: 'DATA HUB',
      icon: '🗂️',
      summary: 'Browse the data products a project registered in the RWTH DATA HUB catalog, and open their Coscine / S3 locations.',
      details: [
        { label: 'Browse', text: 'On the start screen, pick "DATA HUB", enter the project\'s Public ID or Config ID and click Browse. A token is optional.' },
        { label: 'Find', text: 'Search by name, format or keyword, filter by domain and access level, or show only products with a Coscine / S3 location.' },
        { label: 'Open files', text: 'Click a product to see its metadata. "Browse files" on an S3 location opens the remote storage tab with the bucket and folder filled in; enter the read keys there and load the .rds.' },
        { label: 'Web links', text: 'Locations that are not S3 buckets are shown as links only. Ask the data steward to add the S3 URL of the files (https://global.datastorage.nrw/<bucket>/<path>) as a location.' },
      ],
    },
    {
      tab: 'UMAP',
      icon: '🔵',
      summary: 'Visualise all cells in 2-D reduced space, coloured by any metadata column.',
      details: [
        { label: 'Reduction', text: 'Choose the dimensionality reduction to display (UMAP, tSNE, PCA, …) from the sidebar.' },
        { label: 'Colour by', text: 'Select any metadata column — cluster identity, sample, cell type, etc. — to colour cells.' },
        { label: 'Split by', text: 'Optionally split the plot into one panel per category of a second metadata column. Tick "Also apply to Feature / Violin / Box plots" under it in the sidebar to split those tabs too.' },
        { label: 'Subset clusters', text: 'Check/uncheck cluster labels in the sidebar to focus the plot on specific populations.' },
      ],
    },
    {
      tab: 'Feature Plot',
      icon: '🧬',
      summary: 'Overlay gene expression onto the UMAP — one panel per gene, coloured by expression level.',
      details: [
        { label: 'Genes', text: 'Type one or more comma-separated gene names (e.g. CD3E, CD8A). Expression is fetched from the selected assay and slot.' },
        { label: 'Assay / slot', text: 'Set in the sidebar. "data" (log-normalised) is the default; "counts" gives raw counts.' },
        { label: 'Subset', text: 'Only cells in the selected cluster subset are shown.' },
        { label: 'Split by', text: 'With "Also apply to Feature / Violin / Box plots" ticked in the sidebar, each gene gets one row with one panel per split-by category. Axes and the colour scale are shared within a row so the panels can be compared directly.' },
        { label: 'Download PDF', text: 'Exports all gene panels tiled onto a single vector PDF page (like ggsave() in R) — paths stay fully editable when opened in Illustrator, unlike a flattened screenshot.' },
        { label: 'Publication figure (R)', text: 'Renders the same plot in R (ggplot2) on the server from all cells, at the width, height, dpi and format you choose (PDF/SVG/TIFF/PNG). Use this for papers; the web plot is for exploring.' },
      ],
    },
    {
      tab: 'Violin Plot',
      icon: '🎻',
      summary: 'Show the distribution of gene expression across clusters as violin/jitter plots.',
      details: [
        { label: 'Genes', text: 'Comma-separated gene names — one violin group per gene per cluster.' },
        { label: 'Colour by', text: 'Controls which metadata column defines the x-axis grouping.' },
        { label: 'Subset', text: 'Restricts which clusters appear on the x-axis.' },
        { label: 'Split by', text: 'With "Also apply to Feature / Violin / Box plots" ticked in the sidebar, every cluster shows one body per split-by category side by side, coloured by that category (like VlnPlot(split.by = ...)).' },
        { label: 'Download PDF', text: 'Exports all gene panels tiled onto a single vector PDF page (like ggsave() in R) — paths stay fully editable when opened in Illustrator, unlike a flattened screenshot.' },
        { label: 'Publication figure (R)', text: 'Renders the same plot in R (ggplot2) on the server from all cells, at the width, height, dpi and format you choose (PDF/SVG/TIFF/PNG). Use this for papers; the web plot is for exploring.' },
      ],
    },
    {
      tab: 'Box Plot',
      icon: '📦',
      summary: 'Show the distribution of gene expression across clusters as box plots (median, quartiles, outliers) — the same data as Violin Plot, in box-and-whisker form.',
      details: [
        { label: 'Genes', text: 'Comma-separated gene names — one box per gene per cluster.' },
        { label: 'Colour by', text: 'Controls which metadata column defines the x-axis grouping.' },
        { label: 'Subset', text: 'Restricts which clusters appear on the x-axis.' },
        { label: 'Split by', text: 'With "Also apply to Feature / Violin / Box plots" ticked in the sidebar, every cluster shows one body per split-by category side by side, coloured by that category (like VlnPlot(split.by = ...)).' },
        { label: 'Download PDF', text: 'Exports all gene panels tiled onto a single vector PDF page (like ggsave() in R) — paths stay fully editable when opened in Illustrator, unlike a flattened screenshot.' },
        { label: 'Publication figure (R)', text: 'Renders the same plot in R (ggplot2) on the server from all cells, at the width, height, dpi and format you choose (PDF/SVG/TIFF/PNG). Use this for papers; the web plot is for exploring.' },
      ],
    },
    {
      tab: 'Module Score',
      icon: '🧩',
      summary: 'Score every cell for one or more gene modules with Seurat\'s AddModuleScore, then view the scores as a heatmap, feature plot or violin plot.',
      details: [
        { label: 'Gene modules file', text: 'Upload a .csv, .xls or .xlsx file with one column per module: the column header is the module name and the cells below are gene symbols. "Download example CSV" gives a template. Modules with no genes present in the object are skipped.' },
        { label: 'Ctrl genes', text: 'Number of control genes per expression bin used by AddModuleScore (default 50).' },
        { label: 'Assay', text: 'Scores are computed on the assay selected in the sidebar.' },
        { label: 'Views', text: 'Heatmap (mean score per group of the sidebar\'s "Colour by" column, z-scored per module), Feature Plot (score on the UMAP) and Violin Plot (score per group). Pick which modules to show in the Feature and Violin views.' },
      ],
    },
    {
      tab: 'DGE — Clusters',
      icon: '📊',
      summary: 'Run FindAllMarkers to find marker genes for every cluster versus all other clusters.',
      details: [
        { label: 'Group by', text: 'The metadata column that defines clusters (usually seurat_clusters).' },
        { label: 'Statistical test', text: 'wilcox (default), t, MAST, or DESeq2 — each with different assumptions. MAST and DESeq2 can take several minutes; a live R log and elapsed timer show progress while the run is in flight.' },
        { label: 'min.pct', text: 'Minimum fraction of cells expressing a gene in either group for it to be tested — changes which genes are actually tested, unlike the p-val/logFC filters below which only affect display.' },
        { label: 'p-val / logFC thresholds', text: 'Filter results shown in the table; the underlying test uses all genes.' },
        { label: 'Remove TCR/BCR genes', text: 'Strips TRAV/TRBV/IGHV/IGLV gene families to avoid V(D)J noise.' },
        { label: 'Top markers per cluster', text: 'The top N upregulated markers of every cluster (by log2FC or adjusted p, among genes passing the filters) in one figure. Dot plot as in Seurat\'s DotPlot: dot size = percent of cells expressing, colour = mean expression z-scored per gene across clusters and clipped to ±2.5. Heatmap: the same scaled means. Computed over every cell on the server; a gene that marks several clusters is shown once. Both have a "Publication figure (R)" button.' },
        { label: 'Cached results', text: 'Every combination of assay, slot, group-by, test, and TCR/BCR removal is cached against this Seurat object. The "Cached results" panel shows what has already been run (with p-val/logFC thresholds used) — click Load to view the volcano plot and gene table instantly without re-running, or Delete to free up storage. Re-running with identical settings also returns the cached result instead of recomputing. Note: unlike DGE — Conditions, results here are not offered to the Pathway tab (which expects a single two-group comparison, not one-vs-rest per cluster).' },
      ],
    },
    {
      tab: 'DGE — Conditions',
      icon: '⚖️',
      summary: 'Run FindMarkers between two user-defined groups within a metadata column.',
      details: [
        { label: 'Group by', text: 'Metadata column that separates conditions (e.g. sample, treatment).' },
        { label: 'Group 1 / Group 2', text: 'Comma-separated values for each side of the comparison (e.g. "ctrl,ctrl2" vs "treated"). Commas within a field are handled correctly.' },
        { label: 'Statistical test', text: 'wilcox (default), t, MAST, or DESeq2 — same options as DGE — Clusters, since both tabs run through the same FindMarkers/FindAllMarkers backend.' },
        { label: 'Volcano plot', text: 'Every tested gene: –log10(p_adj) against log2FC, significant up/down genes in red/blue and the rest grey, with the p-value and log2FC cut-offs as dashed lines and the up/down counts in the legend. The most significant genes on each side are labelled (choose how many), and you can add your own genes to label. Genes whose p_adj underflows to 0 are drawn at the smallest non-zero p_adj.' },
        { label: 'Save results', text: 'Results are automatically offered to the Pathway tab.' },
        { label: 'Cached results', text: 'Every combination of assay, slot, group column, Group 1/2, test, and TCR/BCR removal is cached against this Seurat object. The "Cached results" panel shows what has already been run — click Load to view the volcano plot and gene table instantly without re-running, or Delete to free up storage.' },
      ],
    },
    {
      tab: 'DGE — Condition2',
      icon: '🎯',
      summary: 'Run FindMarkers between two groups within a subset of cells — e.g. two demux groups inside cluster 1 only.',
      details: [
        { label: 'Condition 1 — subset', text: 'Pick a metadata column (e.g. seurat_clusters) and one or more of its values. Only those cells are kept for the comparison.' },
        { label: 'Condition 2 — compare', text: 'Pick a second metadata column (e.g. demux group) and choose Group 1 / Group 2 values. Leaving Group 2 empty compares Group 1 against all other cells in the subset.' },
        { label: 'Statistical test', text: 'Same options and backend as DGE — Conditions.' },
        { label: 'Results', text: 'Volcano plot and gene table as in DGE — Conditions. Results are cached (subset included in the cache key) and offered to the Pathway tab.' },
      ],
    },
    {
      tab: 'Sub-cluster',
      icon: '🔬',
      summary: 'Subset the clusters currently selected in the sidebar and re-run normalisation, integration, PCA, UMAP, and clustering on just those cells.',
      details: [
        { label: 'Which cells', text: 'Uses the sidebar\'s "Colour by" column and "Subset clusters" checkboxes directly — pick the clusters there first, then switch to this tab and run.' },
        { label: 'Normalisation', text: 'LogNormalize (default) or SCTransform, with an optional comma-separated list of variables to regress out (e.g. percent.mt).' },
        { label: 'PCs / resolution', text: 'Number of principal components, how many of them feed UMAP vs. the neighbour graph, and the clustering resolution — all re-computed from scratch on the subset, independent of the original object\'s settings.' },
        { label: 'Integration', text: 'If the object is integrated, the subset must be re-integrated too, otherwise the new UMAP and clusters are no longer batch-corrected. Choose None, CCA, RPCA, Harmony, or CCA + RPCA + Harmony (as in the pipeline). The tab detects the integrations the object already has (integrated.cca / integrated.rpca / harmony reductions), marks them "(detected)" and preselects them, and warns if you pick None on an integrated object.' },
        { label: 'Sample column', text: 'The metadata column the integration is done over (default "name", the pipeline\'s sample column). The selected cells must come from at least two of its values.' },
        { label: 'Remove TCR/BCR genes', text: 'Excludes TRAV/TRBV/IGHV/IGLV gene families from the PCA feature set, same as the DGE tabs.' },
        { label: 'Result', text: 'A live R log and elapsed timer show progress (this re-runs the full normalisation/PCA/UMAP/clustering steps, so it can take a few minutes). With one integration method (or none) the result has one "umap" and "seurat_clusters". With CCA + RPCA + Harmony, each method gets its own <method>_UMAP and <method>.cluster.<resolution> column, and the preview has UMAP and Colour by pickers. "Download .rds" saves the re-clustered Seurat object; "Save as preset" adds it to the preset library.' },
        { label: 'Small subsets', text: 'RPCA needs enough anchors between samples. On very small subsets it can fail with "Number of anchor cells is less than k.weight"; use CCA or Harmony alone instead.' },
        { label: 'Cached results', text: 'Every combination of clusters, normalisation, integration, sample column, PCs, resolution, and TCR/BCR removal is cached against this Seurat object — the "Cached results" panel lists past runs so you can reload or download them instantly without re-running, or delete them to free up storage.' },
      ],
    },
    {
      tab: 'Re-cluster',
      icon: '🎯',
      summary: 'Re-run clustering on the whole object at a new resolution and add the result as a new metadata column.',
      details: [
        { label: 'Neighbour graph', text: '"Reuse stored graph" (default) runs only FindClusters on the object\'s existing SNN graph, so the new clusters are directly comparable to the original ones. On integrated objects from the Seurat pipeline that stored graph is the Harmony one (the pipeline builds one graph per integration method and keeps the last). "Rebuild from <reduction>" first runs FindNeighbors on the chosen reduction with "PCs in graph" dims (30 by default, same as the pipeline) — use it to cluster on CCA or RPCA. A rebuilt graph is used for this run only and is not saved into the object.' },
        { label: 'Choosing a resolution', text: 'Resolution sets how finely the graph is split: higher gives more, smaller clusters, lower gives fewer, broader ones. Roughly, 0.1–0.4 separates major lineages, 0.5–1.0 is the usual range for cell types (Seurat default 0.8, pipeline default 0.5), and 1.0–2.0+ resolves subtypes and cell states but risks splitting on technical effects. Larger datasets generally need higher values. There is no single correct value: start near the current resolution, step by 0.1–0.3 (each run is its own column), and check the clusters against known markers. Increase the resolution if one cluster mixes markers of distinct cell types; decrease it if neighbouring clusters have no distinguishing markers. The tab\'s "How to choose a cluster resolution" box lists the clusterings already in the object for reference.' },
        { label: 'Resolution / algorithm', text: 'Louvain is Seurat\'s default and what the pipeline uses; Louvain with multilevel refinement and SLM are also available. The random seed is Seurat\'s default (0), so the same resolution and graph reproduce the pipeline\'s clusters.' },
        { label: 'New column', text: 'Results go into a new metadata column (default "recluster_res.<resolution>"); seurat_clusters and all other columns are left untouched. When the run finishes, the sidebar\'s "Colour by" switches to the new column.' },
        { label: 'Add to original preset object', text: 'Unticked (default): the column exists only in this browser session — usable in every plot tab, but not by server-side analyses such as DGE or sub-clustering. Ticked: the column is also written into the preset .rds on the server, so it persists for everyone who loads that preset and can be used by every analysis. Only available for objects loaded from a preset.' },
      ],
    },
    {
      tab: 'Pathway',
      icon: '🛣️',
      summary: 'Run Over-Representation Analysis (ORA) and Gene Set Enrichment Analysis (GSEA) across GO, KEGG, WikiPathways, and MSigDB.',
      details: [
        { label: 'Gene list source', text: 'Three modes — "From DGE" auto-populates from a saved DGE — Conditions run (DGE — Clusters results aren\'t offered here, since pathway analysis expects a single ranked two-group comparison); "Paste" accepts a raw gene list; "Upload CSV" accepts a file with gene, logFC, pval, padj columns.' },
        { label: 'Species', text: 'Auto-detected from gene name capitalisation (>50 % uppercase → human / hsa). Override to hsa or mmu if needed.' },
        { label: 'p-value cutoff', text: 'Applied to all ORA and GSEA results (default 0.05).' },
        { label: 'Methods run', text: 'GO BP/MF/CC (up/down/all), KEGG, WikiPathways, and all available MSigDB collections — H + C1–C8 for human; for mouse, H + a mouse-specific subset (M1, M2, M3, M5, M8) plus C1–C8 via ortholog mapping — both ORA and GSEA per collection.' },
        { label: 'Live log', text: 'A terminal panel shows R output in real time so you can track progress.' },
        { label: 'Results', text: 'Each method appears as a collapsible section with a paginated table of enriched terms.' },
        { label: 'Cached results', text: 'Every combination of gene list, species, p-value cutoff, methods, databases, and MSigDB collections is cached against this Seurat object. The "Cached results" panel lists past runs (with where the gene list came from) — click Load to view the results instantly without re-running, or Delete to free up storage. Re-running with identical inputs also returns the cached result instead of recomputing.' },
      ],
    },
    {
      tab: 'CellChat',
      icon: '💬',
      summary: 'Infer cell-cell communication networks and render an interactive HTML report.',
      details: [
        { label: 'Sample', text: '"ALL" uses every cell; enter a value from the "label" metadata column to analyse a subset.' },
        { label: 'Cell filter', text: '"Filter10" removes cell populations with fewer than 10 cells before inference.' },
        { label: 'Reduction / Cluster column', text: 'Must match the reduction and cluster metadata column actually present in the object.' },
        { label: 'Species', text: 'Human or Mouse — selects the matching CellChat ligand-receptor database.' },
        { label: 'Caching', text: 'The CellChat object is saved as an .rds file; re-running with the same parameters reloads it instantly.' },
        { label: 'Report', text: 'The rendered HTML report opens inside an iframe. It contains UMAP overviews, interaction count/weight matrices, circle plots, heatmaps, and per-pathway signal views.' },
      ],
    },
    {
      tab: 'Metadata',
      icon: '📋',
      summary: 'Per-column statistical summary of the Seurat object metadata, with a CSV export of the full per-cell table.',
      details: [
        { label: 'Numeric columns', text: 'Shows mean ± SD, median [Q1–Q3], and range.' },
        { label: 'Categorical columns', text: 'Shows the number of levels and per-level cell counts (top 8, with a "+N more" overflow).' },
        { label: 'Missing', text: 'Count of empty/NA values per column.' },
        { label: 'Download', text: '"Download metadata CSV" exports the full per-cell metadata table (all columns, one row per cell) as a .csv file.' },
      ],
    },
  ]

  return (
    <div className="p-6 max-w-3xl mx-auto space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-slate-800 mb-1">Explore — user guide</h2>
        <p className="text-sm text-slate-500">
          Load a Seurat <code className="bg-slate-100 px-1 rounded">.rds</code> file from the upload screen to unlock all tabs below.
          The sidebar controls (reduction, colour-by, assay, slot, split-by, cluster subset) apply globally to the visualisation tabs.
        </p>
      </div>

      {sections.map(({ tab, icon, summary, details }) => (
        <div key={tab} className="bg-white rounded-lg border border-slate-200 overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-100 flex items-center gap-2">
            <span className="text-base">{icon}</span>
            <span className="font-medium text-slate-800 text-sm">{tab}</span>
          </div>
          <div className="px-4 py-3 space-y-3">
            <p className="text-sm text-slate-600">{summary}</p>
            <dl className="space-y-1.5">
              {details.map(({ label, text }) => (
                <div key={label} className="flex gap-2 text-sm">
                  <dt className="font-medium text-slate-700 shrink-0 w-40">{label}</dt>
                  <dd className="text-slate-500">{text}</dd>
                </div>
              ))}
            </dl>
          </div>
        </div>
      ))}

      <div className="bg-indigo-50 border border-indigo-100 rounded-lg px-4 py-3 text-sm text-indigo-700 space-y-1">
        <p className="font-medium">Tips</p>
        <ul className="list-disc list-inside space-y-0.5 text-indigo-600">
          <li>DGE — Conditions results are automatically offered to the Pathway tab — no copy-paste needed.</li>
          <li>Pathway analysis and CellChat run as background jobs; you can switch tabs while they compute.</li>
          <li>DGE and CellChat both cache their output — re-running with the same settings is instant, and cached DGE runs are visible in the "Cached results" panel as soon as the Seurat object is loaded, even from previous sessions on the same file.</li>
          <li>Species is auto-detected from gene name case; override it if auto-detection picks the wrong organism.</li>
        </ul>
      </div>
    </div>
  )
}
const GuideTabMemo = memo(GuideTab)

// ── Main page ──────────────────────────────────────────────────────────────────
const TABS = ['UMAP', 'Feature Plot', 'Violin Plot', 'Box Plot', 'Module Score', 'DGE — Clusters', 'DGE — Conditions', 'DGE — Condition2', 'Sub-cluster', 'Re-cluster', 'Pathway', 'CellChat', 'Metadata', 'Guide']

export default function ExplorePage() {
  const [meta,     setMeta]     = useState<SeuratMeta | null>(null)
  const [tab,      setTab]      = useState('UMAP')
  // Tabs mount lazily on first visit (not all 10 up front) and then stay mounted —
  // hidden via CSS rather than unmounted — so switching back preserves their state.
  const [visitedTabs, setVisitedTabs] = useState<Set<string>>(() => new Set(['UMAP']))
  function switchTab(t: string) {
    setTab(t)
    setVisitedTabs(prev => (prev.has(t) ? prev : new Set(prev).add(t)))
  }
  const [reduction, setReduction] = useState('')
  const [colorBy,  setColorBy]  = useState('')
  const [assay,    setAssay]    = useState('RNA')
  const [slot,     setSlot]     = useState('data')
  const [splitBy,  setSplitBy]  = useState('')
  // Whether the sidebar's split-by also applies to the Feature / Violin / Box plot tabs
  const [splitPlots, setSplitPlots] = useState(false)
  const plotSplitBy = splitPlots ? splitBy : ''
  const [selectedClusters, setSelectedClusters] = useState<string[]>([])
  // Bumped whenever a DGE run/load/delete happens, so PathwayTab knows to refetch its
  // cached-results list from the backend (which is the source of truth, not local state).
  const [dgeVersion, setDgeVersion] = useState(0)
  const [cacheStatus, setCacheStatus] = useState<'building' | 'ready' | 'idle'>('idle')
  const cachePollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  async function startCachePolling(sessionId: string, currentAssay: string, currentSlot: string) {
    if (cachePollRef.current) clearInterval(cachePollRef.current)
    cachePollRef.current = null

    const check = async () => {
      const res = await getCacheStatus(sessionId, currentAssay, currentSlot)
      setCacheStatus(res.status === 'ready' ? 'ready' : res.status === 'building' ? 'building' : 'idle')
      return res.status
    }

    // Immediate check so already-cached pairs show "ready" without waiting 10 s
    let status: string
    try { status = await check() } catch { return }
    if (status === 'ready') return

    // Keep polling until ready or 20 min elapsed
    let polls = 0
    cachePollRef.current = setInterval(async () => {
      polls++
      try {
        const s = await check()
        if (s === 'ready' || polls > 120) {
          clearInterval(cachePollRef.current!)
          cachePollRef.current = null
        }
      } catch {
        clearInterval(cachePollRef.current!)
        cachePollRef.current = null
      }
    }, 10000)
  }

  // Restart polling whenever the active (assay, slot) pair or session changes
  const sessionId = meta?.session_id
  useEffect(() => {
    if (!sessionId) return
    startCachePolling(sessionId, assay, slot)
  }, [assay, slot, sessionId])

  function handleDgeChanged() {
    setDgeVersion(v => v + 1)
  }

  // A re-clustering run adds one metadata column (values aligned to meta.cells) —
  // switch "Colour by" to it so the result is visible straight away.
  function handleColumnAdded(column: string, values: string[]) {
    setMeta(m => m && { ...m, metadata: { ...m.metadata, [column]: values } })
    setColorBy(column)
    setSelectedClusters([...new Set(values)])
  }

  function handleLoad(m: SeuratMeta) {
    setMeta(m)
    const reds = Object.keys(m.reductions)
    setReduction(reds.find(r => r.includes('umap')) ?? reds[0] ?? '')
    const cols = Object.keys(m.metadata)
    setColorBy(cols.find(c => c === 'seurat_clusters') ?? cols[0] ?? '')
    const defaultAssay = m.assays.find(a => a === 'RNA') ?? m.assays[0] ?? 'RNA'
    setAssay(defaultAssay)
    const rawSlots = m.assay_slots?.[defaultAssay]
    const availableSlots: string[] = Array.isArray(rawSlots) ? rawSlots : rawSlots ? [rawSlots as string] : ['data']
    setSlot(availableSlots.includes('data') ? 'data' : availableSlots[0] ?? 'data')
    const clVals = [...new Set(Object.values(m.metadata)[0] ?? [])]
    setSelectedClusters(clVals as string[])
    setTab('UMAP')
    setVisitedTabs(new Set(['UMAP']))
    // cache polling is started by the useEffect watching [assay, slot, sessionId]
  }

  if (!meta) return <UploadScreen onLoad={handleLoad} />

  // update cluster list when colorBy changes
  const clusterVals = [...new Set(meta.metadata[colorBy] ?? [])].sort()

  return (
    <div className="flex h-full">
      <Sidebar
        meta={meta} reduction={reduction} setReduction={setReduction}
        colorBy={colorBy} setColorBy={(v: string) => {
          setColorBy(v)
          setSelectedClusters([...new Set(meta.metadata[v] ?? [])] as string[])
        }}
        assay={assay} setAssay={setAssay} slot={slot} setSlot={setSlot}
        splitBy={splitBy} setSplitBy={setSplitBy}
        splitPlots={splitPlots} setSplitPlots={setSplitPlots}
        selectedClusters={selectedClusters} setSelectedClusters={setSelectedClusters}
      />

      <div className="flex-1 flex flex-col overflow-hidden">
        {/* Tab bar */}
        {/* Tabs wrap onto extra rows when they don't fit, so none are cut off on narrow screens. */}
        <div className="flex items-start border-b border-slate-200 bg-white px-4 shrink-0">
          <div className="flex flex-wrap gap-x-1 flex-1 min-w-0">
            {TABS.map(t => (
              <button key={t} onClick={() => switchTab(t)}
                className={`px-3 py-2.5 text-sm font-medium border-b-2 transition-colors whitespace-nowrap
                  ${tab === t ? 'border-indigo-600 text-indigo-600' : 'border-transparent text-slate-500 hover:text-slate-700'}`}>
                {t}
              </button>
            ))}
          </div>
          <div className="shrink-0 flex items-center gap-3 pl-3 py-2.5">
            {cacheStatus === 'building' && (
              <span className="flex items-center gap-1.5 text-xs text-amber-600">
                <svg className="animate-spin w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <circle cx="12" cy="12" r="10" strokeOpacity="0.25" />
                  <path d="M12 2a10 10 0 0 1 10 10" />
                </svg>
                Building expression cache…
              </span>
            )}
            {cacheStatus === 'ready' && (
              <span className="text-xs text-green-600 flex items-center gap-1">
                <svg className="w-3 h-3" viewBox="0 0 20 20" fill="currentColor"><path fillRule="evenodd" d="M16.704 4.153a.75.75 0 0 1 .143 1.052l-8 10.5a.75.75 0 0 1-1.127.075l-4.5-4.5a.75.75 0 0 1 1.06-1.06l3.894 3.893 7.48-9.817a.75.75 0 0 1 1.05-.143Z" clipRule="evenodd" /></svg>
                Gene cache ready
              </span>
            )}
            <CacheManagerButton sessionId={sessionId!} onChanged={() => startCachePolling(sessionId!, assay, slot)} />
            <button onClick={() => {
              if (cachePollRef.current) clearInterval(cachePollRef.current)
              setCacheStatus('idle')
              setMeta(null)
              setTab('UMAP')
              setVisitedTabs(new Set(['UMAP']))
            }}
              className="text-xs text-slate-400 hover:text-slate-600">
              ↩ Load new file
            </button>
          </div>
        </div>

        {/* Tab content — each tab mounts lazily on first visit, then stays mounted
            (hidden via CSS) to preserve its state; tabs never visited aren't in the
            DOM at all, so switching tabs no longer fires every tab's data fetches
            up front and unrelated re-renders don't cascade into unvisited tabs. */}
        <div className="flex-1 overflow-auto bg-slate-50">
          {visitedTabs.has('UMAP') && (
            <div className={tab === 'UMAP' ? '' : 'hidden'}>
              <UMAPTabMemo meta={meta} reduction={reduction} colorBy={colorBy}
                splitBy={splitBy} selectedClusters={selectedClusters} />
            </div>
          )}
          {visitedTabs.has('Feature Plot') && (
            <div className={tab === 'Feature Plot' ? '' : 'hidden'}>
              <FeaturePlotTabMemo meta={meta} reduction={reduction}
                assay={assay} slot={slot} selectedClusters={selectedClusters}
                colorBy={colorBy} splitBy={plotSplitBy} sessionId={meta.session_id} />
            </div>
          )}
          {visitedTabs.has('Violin Plot') && (
            <div className={tab === 'Violin Plot' ? '' : 'hidden'}>
              <DistributionPlotTabMemo meta={meta} assay={assay} slot={slot}
                selectedClusters={selectedClusters} colorBy={colorBy} splitBy={plotSplitBy} sessionId={meta.session_id} plotType="violin" />
            </div>
          )}
          {visitedTabs.has('Box Plot') && (
            <div className={tab === 'Box Plot' ? '' : 'hidden'}>
              <DistributionPlotTabMemo meta={meta} assay={assay} slot={slot}
                selectedClusters={selectedClusters} colorBy={colorBy} splitBy={plotSplitBy} sessionId={meta.session_id} plotType="box" />
            </div>
          )}
          {visitedTabs.has('Module Score') && (
            <div className={tab === 'Module Score' ? '' : 'hidden'}>
              <ModuleScoreTabMemo meta={meta} reduction={reduction} assay={assay}
                colorBy={colorBy} sessionId={meta.session_id} />
            </div>
          )}
          {visitedTabs.has('DGE — Clusters') && (
            <div className={tab === 'DGE — Clusters' ? '' : 'hidden'}>
              <DGETabMemo meta={meta} assay={assay} slot={slot} colorBy={colorBy} reduction={reduction}
                sessionId={meta.session_id} mode="clusters" onDgeChanged={handleDgeChanged} />
            </div>
          )}
          {visitedTabs.has('DGE — Conditions') && (
            <div className={tab === 'DGE — Conditions' ? '' : 'hidden'}>
              <DGETabMemo meta={meta} assay={assay} slot={slot} colorBy={colorBy}
                sessionId={meta.session_id} mode="conditions" onDgeChanged={handleDgeChanged} />
            </div>
          )}
          {visitedTabs.has('DGE — Condition2') && (
            <div className={tab === 'DGE — Condition2' ? '' : 'hidden'}>
              <DGETabMemo meta={meta} assay={assay} slot={slot} colorBy={colorBy}
                sessionId={meta.session_id} mode="conditions2" onDgeChanged={handleDgeChanged} />
            </div>
          )}
          {visitedTabs.has('Sub-cluster') && (
            <div className={tab === 'Sub-cluster' ? '' : 'hidden'}>
              <SubclusterTabMemo meta={meta} sessionId={meta.session_id} colorBy={colorBy} selectedClusters={selectedClusters} />
            </div>
          )}
          {visitedTabs.has('Re-cluster') && (
            <div className={tab === 'Re-cluster' ? '' : 'hidden'}>
              <ReclusterTabMemo meta={meta} sessionId={meta.session_id} reduction={reduction}
                onColumnAdded={handleColumnAdded} />
            </div>
          )}
          {visitedTabs.has('Pathway') && (
            <div className={tab === 'Pathway' ? '' : 'hidden'}>
              <PathwayTabMemo meta={meta} sessionId={meta.session_id} dgeVersion={dgeVersion} />
            </div>
          )}
          {visitedTabs.has('CellChat') && (
            <div className={tab === 'CellChat' ? '' : 'hidden'}>
              <CellChatTabMemo meta={meta} sessionId={meta.session_id} />
            </div>
          )}
          {visitedTabs.has('Metadata') && (
            <div className={tab === 'Metadata' ? '' : 'hidden'}>
              <MetadataTabMemo meta={meta} />
            </div>
          )}
          {visitedTabs.has('Guide') && (
            <div className={tab === 'Guide' ? '' : 'hidden'}>
              <GuideTabMemo />
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
