// Publication-figure export. The Plotly plots on the Explore page are for
// exploration; this button sends the plotted data to the server, where
// R/ggplot2 (backend/app/r_scripts/render_figure.R) renders the figure at the
// exact size, resolution and format the user picks in the dialog.
import { useEffect, useState } from 'react'
import toast from 'react-hot-toast'
import { renderFigure, FigureFormat, FigureOptions, FigurePlotType } from '../api/explore'

// ── Spec ──────────────────────────────────────────────────────────────────────
export interface FigureSpec {
  plot_type: FigurePlotType
  title:     string
  filename:  string
  data:      Record<string, unknown>
  // Dialog hints
  defaultWidthMm:  number
  defaultHeightMm: number
  panels:          number      // > 1 shows the "columns" control
  defaultNcol?:    number
  defaultShowTitle?: boolean   // most figures carry their title in the caption
  hasPoints?:      boolean     // point size + rasterise controls
  canLabel?:       boolean     // "label groups" control
  categorical?:    boolean     // palette control
}

const naturalSort = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true })
const r4 = (v: number) => (Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 : null)

export function safeFilename(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+|[._]+$/g, '').slice(0, 120) || 'figure'
}

// Columnar factor: integer codes into a level list. Much smaller than repeating
// the strings for every cell. -1 = missing.
export function encodeFactor(values: string[], levels?: string[]) {
  const lv = levels ?? [...new Set(values)].sort(naturalSort)
  const idx = new Map(lv.map((l, i) => [l, i]))
  return { levels: lv, codes: values.map(v => idx.get(v) ?? -1) }
}

const roundAll = (v: number[]) => v.map(r4)
const roundFeatures = (f: Record<string, number[]>) =>
  Object.fromEntries(Object.entries(f).map(([k, v]) => [k, roundAll(v)]))

function grid(n: number, ncol?: number) {
  const cols = Math.max(1, Math.min(n, ncol ?? Math.ceil(Math.sqrt(n))))
  return { cols, rows: Math.ceil(n / cols) }
}

// Standard journal figure widths (Nature: 89 / 120 / 183 mm; Cell and Science
// are within a few mm). Default sizes snap up to the nearest one so a figure
// drops into a column at 100% scale and its font sizes stay what was chosen.
export const COLUMN_WIDTHS_MM = [89, 120, 183]
const MAX_PAGE_HEIGHT_MM = 247   // full-page figure height
function snapWidth(needMm: number): number {
  return COLUMN_WIDTHS_MM.find(w => w >= needMm) ?? Math.ceil(needMm)
}
const clampHeight = (mm: number) => Math.round(Math.min(Math.max(mm, 45), MAX_PAGE_HEIGHT_MM))

// Axis labels as papers write them: UMAP_1, tSNE_1, PC_1 (Seurat stores them lower-case).
function reductionLabel(red: string): string {
  const known: Record<string, string> = { umap: 'UMAP', tsne: 'tSNE', pca: 'PC' }
  return known[red.toLowerCase()] ?? red
}

// ── Builders ──────────────────────────────────────────────────────────────────
// Each mirrors one kind of web plot. Values are passed for every cell (the web
// view subsamples large datasets for speed; a figure should not).

export function buildEmbeddingSpec(p: {
  reduction: string; x: number[]; y: number[]; group: string[]; split?: string[] | null
  colors: Record<string, string>; legendTitle: string; title: string; filename: string
}): FigureSpec {
  const splitF = p.split ? encodeFactor(p.split) : null
  const n = splitF ? splitF.levels.length : 1
  const { cols, rows } = grid(n)
  const rl = reductionLabel(p.reduction)
  // Single UMAP: 1.5 columns leaves room for the legend beside a square panel.
  // Split: double column, square facets, legend on the right (~35 mm).
  const width = n === 1 ? 120 : 183
  const facet = n === 1 ? 0 : (width - 35) / cols
  return {
    plot_type: 'embedding', title: p.title, filename: safeFilename(p.filename),
    data: {
      x: roundAll(p.x), y: roundAll(p.y), group: encodeFactor(p.group), split: splitF,
      colors: p.colors, x_label: `${rl}_1`, y_label: `${rl}_2`, legend_title: p.legendTitle,
    },
    defaultWidthMm: width, defaultHeightMm: n === 1 ? 95 : clampHeight(rows * facet + 15),
    panels: n, defaultNcol: cols, hasPoints: true, canLabel: true, categorical: true,
    defaultShowTitle: false,
  }
}

export function buildFeatureSpec(p: {
  reduction: string; x: number[]; y: number[]; features: Record<string, number[]>
  split?: string[] | null; labelGroup?: string[] | null; legendTitle?: string; filename: string
}): FigureSpec {
  const n = Object.keys(p.features).length
  const splitF = p.split ? encodeFactor(p.split) : null
  // Split: one row per feature, one facet per split group (Seurat's FeaturePlot(split.by)).
  const ncol = splitF ? 1 : grid(n).cols
  const { cols, rows } = grid(n, ncol)
  // Each panel is a square plot plus its colour bar (~18 mm) and axis (~10 mm).
  const facets = splitF ? splitF.levels.length : 1
  const width = n === 1 && facets === 1 ? 89 : facets === 2 && n === 1 ? 120 : 183
  const square = (width / cols - 28) / facets
  const rl = reductionLabel(p.reduction)
  return {
    plot_type: 'feature', title: '', filename: safeFilename(p.filename),
    data: {
      x: roundAll(p.x), y: roundAll(p.y), features: roundFeatures(p.features), split: splitF,
      label_group: p.labelGroup ? encodeFactor(p.labelGroup) : null,
      x_label: `${rl}_1`, y_label: `${rl}_2`, legend_title: p.legendTitle ?? 'Expression',
    },
    defaultWidthMm: width, defaultHeightMm: clampHeight(rows * (square + 18)),
    panels: n, defaultNcol: ncol, hasPoints: true, canLabel: !!p.labelGroup,
  }
}

export function buildDistributionSpec(p: {
  kind: 'violin' | 'box'; group: string[]; groupLevels: string[]; features: Record<string, number[]>
  split?: string[] | null; splitTitle?: string; colors: Record<string, string>
  splitColors?: Record<string, string>; xLabel: string; yLabel: string; filename: string
}): FigureSpec {
  const n = Object.keys(p.features).length
  const splitF = p.split ? encodeFactor(p.split) : null
  const nBodies = p.groupLevels.length * (splitF ? splitF.levels.length : 1)
  // ~5 mm per violin/box plus the y axis; a split legend adds ~25 mm.
  const panelNeed = Math.max(45, nBodies * 5 + 25) + (splitF ? 25 : 0)
  const ncol = n === 1 ? 1 : Math.max(1, Math.min(2, Math.floor(183 / panelNeed)))
  const { cols, rows } = grid(n, ncol)
  // Rotated group labels need more room under each panel.
  const angled = p.groupLevels.length > 6 || p.groupLevels.some(l => l.length > 3)
  return {
    plot_type: 'distribution', title: '', filename: safeFilename(p.filename),
    data: {
      kind: p.kind, group: encodeFactor(p.group, [...p.groupLevels].sort(naturalSort)),
      split: splitF, split_title: p.splitTitle ?? '', features: roundFeatures(p.features),
      colors: p.colors, split_colors: p.splitColors ?? null, x_label: p.xLabel, y_label: p.yLabel,
    },
    defaultWidthMm: snapWidth(cols * panelNeed),
    defaultHeightMm: clampHeight(rows * (angled ? 60 : 50)),
    panels: n, defaultNcol: ncol, categorical: true,
  }
}

export function buildHeatmapSpec(p: {
  rows: string[]; cols: string[]; z: number[][]; xLabel: string; yLabel: string
  legendTitle: string; filename: string
  rowMm?: number          // height per row; gene lists need less than module names
  italicRows?: boolean    // gene symbols are set in italics
}): FigureSpec {
  return {
    plot_type: 'heatmap', title: '', filename: safeFilename(p.filename),
    data: { rows: p.rows, cols: p.cols, z: p.z.map(roundAll), x_label: p.xLabel, y_label: p.yLabel,
            legend_title: p.legendTitle, italic_rows: !!p.italicRows },
    defaultWidthMm: snapWidth(p.cols.length * 5 + 55),
    defaultHeightMm: clampHeight(p.rows.length * (p.rowMm ?? 6) + 30),
    panels: 1,
  }
}

export function buildVolcanoSpec(p: {
  gene: string[]; log2fc: number[]; neglog10p: number[]; label: string[]
  sig: number[]            // 1 up, -1 down, 0 not significant
  fcCut: number; pCut: number   // thresholds; pCut on the -log10 scale
  upLabel: string; downLabel: string; title: string; filename: string
}): FigureSpec {
  return {
    plot_type: 'volcano', title: p.title, filename: safeFilename(p.filename),
    data: {
      gene: p.gene, log2fc: roundAll(p.log2fc), neglog10p: roundAll(p.neglog10p), sig: p.sig,
      label: p.label, fc_cut: p.fcCut, p_cut: r4(p.pCut),
      up_label: p.upLabel, down_label: p.downLabel,
    },
    defaultWidthMm: 120, defaultHeightMm: 95, panels: 1, hasPoints: true, defaultShowTitle: true,
  }
}

// Seurat-style marker dot plot: genes x groups, dot size = % expressing,
// colour = scaled mean expression.
export function buildMarkerDotplotSpec(p: {
  genes: string[]; groups: string[]; pct: (number | null)[][]; z: (number | null)[][]
  groupLabel: string; filename: string
}): FigureSpec {
  const longestGroup = Math.max(...p.groups.map(g => g.length), 1)
  const longestGene  = Math.max(...p.genes.map(g => g.length), 1)
  return {
    plot_type: 'marker_dotplot', title: '', filename: safeFilename(p.filename),
    data: {
      genes: p.genes, groups: p.groups, y_label: p.groupLabel,
      pct: p.pct.map(r => r.map(v => (v == null ? null : r4(v)))),
      z:   p.z.map(r => r.map(v => (v == null ? null : r4(v)))),
    },
    // ~3.2 mm per gene column plus y labels and the two legends.
    defaultWidthMm: snapWidth(p.genes.length * 3.2 + longestGroup * 1.6 + 38),
    defaultHeightMm: clampHeight(p.groups.length * 4.5 + longestGene * 1.5 + 12),
    panels: 1, defaultShowTitle: false,
  }
}

export function buildDotplotSpec(p: {
  term: string[]; x: number[]; size: number[]; color: number[]
  xLabel: string; sizeLabel: string; colorLabel: string; title: string; filename: string
}): FigureSpec {
  return {
    plot_type: 'dotplot', title: p.title, filename: safeFilename(p.filename),
    data: { term: p.term, x: p.x, size: p.size, color: p.color, x_label: p.xLabel, size_label: p.sizeLabel, color_label: p.colorLabel },
    defaultWidthMm: 183, defaultHeightMm: clampHeight(p.term.length * 6 + 25), panels: 1,
    defaultShowTitle: false,
  }
}

// ── Dialog ────────────────────────────────────────────────────────────────────
type Units = FigureOptions['units']
const MM_PER: Record<Units, number> = { mm: 1, cm: 10, in: 25.4 }
// Versioned: bump when the defaults change so earlier saved settings don't mask them.
const PREFS_KEY = 'rfigure.prefs.v2'

// Remembered per browser so a user's journal settings carry over between figures.
type Prefs = Pick<FigureOptions, 'format' | 'units' | 'dpi' | 'base_size' | 'font' | 'legend_position'
  | 'legend_text_size' | 'legend_key_scale' | 'palette' | 'raster'>
// Publication defaults: vector PDF, 300 dpi for the rasterised dots (the usual
// minimum for colour figures), 8 pt titles over 7 pt labels in Helvetica/Arial
// (journals ask for 5-8 pt sans-serif at final size), legend at the right, and
// the ggplot2/Seurat colours most single-cell papers use.
const DEFAULT_PREFS: Prefs = {
  format: 'pdf', units: 'mm', dpi: 300, base_size: 8, font: 'sans',
  legend_position: 'right', legend_text_size: null, legend_key_scale: 1,
  palette: 'hue', raster: true,
}
function loadPrefs(): Prefs {
  try { return { ...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') } }
  catch { return DEFAULT_PREFS }
}
function savePrefs(p: Prefs) {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(p)) } catch { /* storage unavailable */ }
}

const round2 = (v: number) => Math.round(v * 100) / 100
const FORMATS: { value: FigureFormat; label: string }[] = [
  { value: 'pdf',  label: 'PDF (vector)' },
  { value: 'svg',  label: 'SVG (vector)' },
  { value: 'tiff', label: 'TIFF (LZW)' },
  { value: 'png',  label: 'PNG' },
]
const WIDTH_PRESETS = COLUMN_WIDTHS_MM.map((mm, i) => ({
  mm, label: ['Single column', '1.5 column', 'Double column'][i], hint: `${mm} mm`,
}))
const KEY_SCALES = [0.75, 1, 1.25, 1.5, 2]
const DPI_PRESETS = [300, 600, 1200]

const inputCls = 'border border-slate-300 rounded px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-400'
const labelCls = 'text-xs font-medium text-slate-600'

function FigureDialog({ spec, onClose }: { spec: FigureSpec; onClose: () => void }) {
  const prefs = loadPrefs()
  const [format,   setFormat]   = useState<FigureFormat>(prefs.format)
  const [units,    setUnits]    = useState<Units>(prefs.units)
  const [width,    setWidth]    = useState(round2(spec.defaultWidthMm / MM_PER[prefs.units]))
  const [height,   setHeight]   = useState(round2(spec.defaultHeightMm / MM_PER[prefs.units]))
  const [dpi,      setDpi]      = useState(prefs.dpi)
  const [baseSize, setBaseSize] = useState(prefs.base_size)
  const [font,     setFont]     = useState(prefs.font)
  const [legend,   setLegend]   = useState(prefs.legend_position)
  const [legendText, setLegendText] = useState(prefs.legend_text_size == null ? '' : String(prefs.legend_text_size))
  const [keyScale, setKeyScale] = useState(prefs.legend_key_scale)
  const [legendNcol, setLegendNcol] = useState('')
  const [palette,  setPalette]  = useState(prefs.palette)
  const [raster,   setRaster]   = useState(prefs.raster)
  const [pointSize, setPointSize] = useState('')
  const [ncol,     setNcol]     = useState(spec.defaultNcol ?? 1)
  const [title,    setTitle]    = useState(spec.title)
  const [showTitle, setShowTitle] = useState(!!spec.title && (spec.defaultShowTitle ?? true))
  const [labelGroups, setLabelGroups] = useState(true)
  const [filename, setFilename] = useState(spec.filename)
  const [busy,     setBusy]     = useState(false)
  const [error,    setError]    = useState<string | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, onClose])

  function changeUnits(u: Units) {
    const f = MM_PER[units] / MM_PER[u]
    setWidth(w => round2(w * f)); setHeight(h => round2(h * f)); setUnits(u)
  }
  function applyWidthPreset(mm: number) {
    // Keep the aspect ratio so the layout doesn't distort.
    const newW = round2(mm / MM_PER[units])
    setHeight(h => (width > 0 ? round2(h * newW / width) : h))
    setWidth(newW)
  }

  const vector = format === 'pdf' || format === 'svg'
  const widthIn = width * MM_PER[units] / 25.4
  const heightIn = height * MM_PER[units] / 25.4
  const pxW = Math.round(widthIn * dpi), pxH = Math.round(heightIn * dpi)

  async function submit() {
    if (!(width > 0 && height > 0)) { setError('Width and height must be positive'); return }
    if (!(dpi >= 72 && dpi <= 2400)) { setError('Resolution must be between 72 and 2400 dpi'); return }
    const ps = pointSize.trim() === '' ? null : Number(pointSize)
    if (ps !== null && !(ps > 0)) { setError('Point size must be a positive number (or blank for auto)'); return }
    const lts = legendText.trim() === '' ? null : Number(legendText)
    if (lts !== null && !(lts >= 3 && lts <= 36)) { setError('Legend text size must be 3–36 pt (or blank for automatic)'); return }
    const lnc = legendNcol.trim() === '' ? null : Math.round(Number(legendNcol))
    if (lnc !== null && !(lnc >= 1 && lnc <= 20)) { setError('Legend columns must be 1–20 (or blank for automatic)'); return }
    const options: FigureOptions = {
      format, width, height, units, dpi, base_size: baseSize, font,
      point_size: ps, raster, ncol: spec.panels > 1 ? ncol : null,
      show_title: showTitle, legend_position: legend,
      legend_text_size: lts, legend_key_scale: keyScale, legend_ncol: lnc,
      label_groups: labelGroups, palette,
    }
    savePrefs({ format, units, dpi, base_size: baseSize, font, legend_position: legend,
      legend_text_size: lts, legend_key_scale: keyScale, palette, raster })
    setBusy(true); setError(null)
    try {
      await renderFigure({
        plot_type: spec.plot_type, title: showTitle ? title : '', filename: safeFilename(filename),
        data: spec.data, options,
      })
      toast.success('Figure rendered in R and downloaded')
      onClose()
    } catch (e: any) {
      const detail = e?.response?.data?.detail
      setError(typeof detail === 'string' ? detail : (e?.message ?? 'Figure rendering failed'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4"
      onMouseDown={e => { if (e.target === e.currentTarget && !busy) onClose() }}>
      <div className="bg-white rounded-xl shadow-xl w-full max-w-xl max-h-[92vh] overflow-auto" role="dialog" aria-modal="true">
        <div className="px-5 py-3 border-b border-slate-200 flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-slate-800">Publication figure</h3>
            <p className="text-xs text-slate-500">Rendered in R (ggplot2) on the server, from all cells, not a screenshot of the web view.</p>
          </div>
          <button onClick={onClose} disabled={busy} className="text-slate-400 hover:text-slate-600 text-lg leading-none disabled:opacity-40" aria-label="Close">×</button>
        </div>

        <div className="px-5 py-4 space-y-4">
          {/* Size */}
          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <span className={labelCls}>Size</span>
              <div className="flex gap-1">
                {WIDTH_PRESETS.map(p => (
                  <button key={p.mm} type="button" onClick={() => applyWidthPreset(p.mm)}
                    title={`Set width to ${p.hint}, keeping the aspect ratio`}
                    className="text-[11px] border border-slate-200 rounded px-1.5 py-0.5 text-slate-600 hover:bg-indigo-50 hover:border-indigo-300">
                    {p.label} <span className="text-slate-400">{p.hint}</span>
                  </button>
                ))}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <label className="text-xs text-slate-500">W</label>
              <input type="number" min={0} step="any" value={width} onChange={e => setWidth(Number(e.target.value))} className={`${inputCls} w-24`} />
              <span className="text-slate-400">×</span>
              <label className="text-xs text-slate-500">H</label>
              <input type="number" min={0} step="any" value={height} onChange={e => setHeight(Number(e.target.value))} className={`${inputCls} w-24`} />
              <select value={units} onChange={e => changeUnits(e.target.value as Units)} className={inputCls}>
                <option value="mm">mm</option><option value="cm">cm</option><option value="in">inch</option>
              </select>
            </div>
          </section>

          {/* Format + resolution */}
          <section className="grid grid-cols-2 gap-4">
            <div className="space-y-1">
              <span className={labelCls}>Format</span>
              <select value={format} onChange={e => setFormat(e.target.value as FigureFormat)} className={`${inputCls} w-full`}>
                {FORMATS.map(f => <option key={f.value} value={f.value}>{f.label}</option>)}
              </select>
            </div>
            <div className="space-y-1">
              <span className={labelCls}>Resolution (dpi)</span>
              <div className="flex items-center gap-1">
                {DPI_PRESETS.map(d => (
                  <button key={d} type="button" onClick={() => setDpi(d)}
                    className={`text-xs border rounded px-1.5 py-1 ${dpi === d ? 'border-indigo-500 bg-indigo-50 text-indigo-700' : 'border-slate-200 text-slate-600 hover:bg-slate-50'}`}>
                    {d}
                  </button>
                ))}
                <input type="number" min={72} max={2400} value={dpi} onChange={e => setDpi(Number(e.target.value))} className={`${inputCls} w-20`} />
              </div>
            </div>
          </section>
          <p className="text-xs text-slate-500 -mt-2">
            {vector
              ? <>Vector output; text and axes stay editable. {spec.hasPoints && raster ? <>Cell dots are embedded as an image at {dpi} dpi.</> : null}</>
              : <>{pxW.toLocaleString()} × {pxH.toLocaleString()} px.</>}
            {' '}Typical journal requirements: 300 dpi for photos/colour, 600 for combination art, 1000–1200 for line art.
          </p>

          {/* Typography + layout */}
          <section className="grid grid-cols-3 gap-3">
            <div className="space-y-1">
              <span className={labelCls}>Font size (pt)</span>
              <input type="number" min={4} max={36} step={0.5} value={baseSize} onChange={e => setBaseSize(Number(e.target.value))} className={`${inputCls} w-full`} />
            </div>
            <div className="space-y-1">
              <span className={labelCls}>Font</span>
              <select value={font} onChange={e => setFont(e.target.value as 'sans' | 'serif')} className={`${inputCls} w-full`}>
                <option value="sans">Helvetica / Arial</option><option value="serif">Times</option>
              </select>
            </div>
            {spec.panels > 1 && (
              <div className="space-y-1">
                <span className={labelCls}>Panel columns</span>
                <input type="number" min={1} max={Math.min(20, spec.panels)} value={ncol} onChange={e => setNcol(Math.max(1, Number(e.target.value)))} className={`${inputCls} w-full`} />
              </div>
            )}
            {spec.hasPoints && (
              <div className="space-y-1">
                <span className={labelCls}>Point size</span>
                <input type="number" min={0} step={0.05} placeholder="auto" value={pointSize} onChange={e => setPointSize(e.target.value)} className={`${inputCls} w-full`} />
              </div>
            )}
            {spec.categorical && (
              <div className="space-y-1">
                <span className={labelCls}>Colours</span>
                <select value={palette} onChange={e => setPalette(e.target.value as FigureOptions['palette'])} className={`${inputCls} w-full`}>
                  <option value="hue">ggplot2 / Seurat default</option>
                  <option value="web">Same as web view</option>
                  <option value="okabe_ito">Okabe–Ito (colour-blind safe, ≤ 8)</option>
                </select>
              </div>
            )}
          </section>

          {/* Legend */}
          <section className="space-y-1">
            <span className={labelCls}>Legend</span>
            <div className="grid grid-cols-4 gap-3">
              <label className="space-y-1">
                <span className="text-[11px] text-slate-500">Position</span>
                <select value={legend} onChange={e => setLegend(e.target.value as FigureOptions['legend_position'])} className={`${inputCls} w-full`}>
                  {['right', 'bottom', 'top', 'left', 'none'].map(l => <option key={l} value={l}>{l}</option>)}
                </select>
              </label>
              <label className="space-y-1">
                <span className="text-[11px] text-slate-500">Text size (pt)</span>
                <input type="number" min={3} max={36} step={0.5} placeholder={`${Math.max(baseSize - 1, 4)} (auto)`}
                  value={legendText} onChange={e => setLegendText(e.target.value)} disabled={legend === 'none'}
                  className={`${inputCls} w-full disabled:bg-slate-50`} />
              </label>
              <label className="space-y-1" title="Scales the legend keys, dots and colour bars">
                <span className="text-[11px] text-slate-500">Key size</span>
                <select value={keyScale} onChange={e => setKeyScale(Number(e.target.value))} disabled={legend === 'none'}
                  className={`${inputCls} w-full disabled:bg-slate-50`}>
                  {KEY_SCALES.map(k => <option key={k} value={k}>{k}×{k === 1 ? ' (default)' : ''}</option>)}
                </select>
              </label>
              <label className="space-y-1">
                <span className="text-[11px] text-slate-500">Columns</span>
                <input type="number" min={1} max={20} placeholder="auto" value={legendNcol}
                  onChange={e => setLegendNcol(e.target.value)} disabled={legend === 'none'}
                  className={`${inputCls} w-full disabled:bg-slate-50`} />
              </label>
            </div>
          </section>

          <section className="space-y-2">
            {spec.title !== '' && (
              <div className="flex items-center gap-2">
                <label className="flex items-center gap-1.5 text-xs text-slate-600 shrink-0">
                  <input type="checkbox" checked={showTitle} onChange={e => setShowTitle(e.target.checked)} /> Title
                </label>
                <input value={title} onChange={e => setTitle(e.target.value)} disabled={!showTitle} className={`${inputCls} flex-1 disabled:bg-slate-50 disabled:text-slate-400`} />
              </div>
            )}
            <div className="flex flex-wrap gap-x-5 gap-y-1">
              {spec.canLabel && (
                <label className="flex items-center gap-1.5 text-xs text-slate-600">
                  <input type="checkbox" checked={labelGroups} onChange={e => setLabelGroups(e.target.checked)} /> Label groups on the plot
                </label>
              )}
              {spec.hasPoints && vector && (
                <label className="flex items-center gap-1.5 text-xs text-slate-600" title="Keeps file size small and opening fast in Illustrator; axes and text remain vector">
                  <input type="checkbox" checked={raster} onChange={e => setRaster(e.target.checked)} /> Rasterise dots (recommended for many cells)
                </label>
              )}
            </div>
            <div className="flex items-center gap-2">
              <span className={`${labelCls} shrink-0`}>File name</span>
              <input value={filename} onChange={e => setFilename(e.target.value)} className={`${inputCls} flex-1`} />
              <span className="text-xs text-slate-400">.{format}</span>
            </div>
          </section>

          {error && (
            <div className="p-2.5 bg-red-50 border border-red-200 rounded text-xs text-red-700 font-mono whitespace-pre-wrap max-h-40 overflow-auto">{error}</div>
          )}
        </div>

        <div className="px-5 py-3 border-t border-slate-200 flex items-center justify-end gap-2 bg-slate-50 rounded-b-xl">
          <button onClick={onClose} disabled={busy} className="px-3 py-1.5 text-sm text-slate-600 hover:text-slate-800 disabled:opacity-40">Cancel</button>
          <button onClick={submit} disabled={busy}
            className="px-4 py-1.5 text-sm bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg disabled:opacity-60">
            {busy ? 'Rendering in R…' : 'Generate & download'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Button ────────────────────────────────────────────────────────────────────
// `build` runs on click, so the (possibly large) per-cell payload is only
// assembled when the user actually asks for a figure.
export function RFigureButton({ build, small = false, label = 'Publication figure (R)' }: {
  build: () => FigureSpec | null; small?: boolean; label?: string
}) {
  const [spec, setSpec] = useState<FigureSpec | null>(null)
  function open() {
    try {
      const s = build()
      if (!s) { toast.error('Nothing to export yet'); return }
      setSpec(s)
    } catch (e) {
      toast.error('Could not prepare figure data: ' + String(e))
    }
  }
  return (
    <>
      <button type="button" onClick={open}
        title="Render this plot in R at a chosen size and resolution for publication"
        className={`${small ? 'px-2 py-1 text-xs' : 'px-3 py-2 text-sm'} border border-indigo-300 text-indigo-700 bg-indigo-50 hover:bg-indigo-100 rounded-lg whitespace-nowrap`}>
        ⎙ {label}
      </button>
      {spec && <FigureDialog spec={spec} onClose={() => setSpec(null)} />}
    </>
  )
}
