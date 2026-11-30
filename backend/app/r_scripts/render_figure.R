# Publication-quality figure renderer.
#
# The web UI is for exploration only (Plotly). This script renders the same plot
# server-side with ggplot2 and writes a publication-ready file at an exact
# physical size and resolution.
#
# Usage: Rscript render_figure.R <spec.json> <out_file>
#
# spec.json:
#   plot_type: embedding | feature | distribution | heatmap | volcano | dotplot |
#              marker_dotplot
#   title:     optional overall title
#   data:      plot-type-specific columnar data (see the plot_* functions below)
#   options:   format (pdf|svg|png|tiff), width, height, units (mm|cm|in), dpi,
#              base_size (pt), font (sans|serif), point_size (NULL = auto),
#              raster (rasterise dense point layers in vector output), ncol,
#              show_title, legend_position, legend_text_size (pt, NULL = font - 1),
#              legend_key_scale (multiplier for keys, dots and colour bars),
#              legend_ncol (NULL = auto), label_groups, palette (web|hue|okabe_ito)
#
# Prints a single JSON line ({"status":"ok",...}) on success.

suppressPackageStartupMessages({
  library(jsonlite)
  library(ggplot2)
  library(patchwork)
  library(ggrepel)
})

args      <- commandArgs(trailingOnly = TRUE)
spec_path <- args[1]
out_path  <- args[2]

spec <- fromJSON(spec_path, simplifyVector = TRUE)
opt  <- spec$options
dat  <- spec$data

`%||%` <- function(a, b) if (is.null(a) || length(a) == 0 || (length(a) == 1 && is.na(a))) b else a

fmt        <- tolower(opt$format %||% "pdf")
units      <- opt$units %||% "mm"
width      <- as.numeric(opt$width)
height     <- as.numeric(opt$height)
dpi        <- as.numeric(opt$dpi %||% 300)
base_size  <- as.numeric(opt$base_size %||% 8)
family     <- if (identical(opt$font, "serif")) "Times" else "Helvetica"
show_title <- isTRUE(opt$show_title %||% TRUE)
legend_pos <- opt$legend_position %||% "right"
# Body text one point below the title size: 8 pt titles over 7 pt tick and
# legend labels is the common journal convention (Nature/Cell: 5-8 pt).
small_size <- max(base_size - 1, 4)
legend_txt <- as.numeric(opt$legend_text_size %||% small_size)
key_scale  <- as.numeric(opt$legend_key_scale %||% 1)
legend_ncol_opt <- opt$legend_ncol %||% NULL
if (!is.null(legend_ncol_opt)) legend_ncol_opt <- as.integer(legend_ncol_opt)
label_grp  <- isTRUE(opt$label_groups %||% TRUE)
palette    <- opt$palette %||% "web"
ncol_opt   <- opt$ncol %||% NULL
if (!is.null(ncol_opt)) ncol_opt <- as.integer(ncol_opt)
is_vector  <- fmt %in% c("pdf", "svg")
use_raster <- is_vector && isTRUE(opt$raster %||% TRUE) && requireNamespace("ggrastr", quietly = TRUE)

# Text drawn by geoms is sized in mm; convert from points.
geom_text_size <- function(pt) pt / .pt

# ── Theme ─────────────────────────────────────────────────────────────────────
theme_pub <- function() {
  theme_classic(base_size = base_size, base_family = family,
                base_line_size = base_size / 32, base_rect_size = base_size / 32) +
    theme(
      text              = element_text(colour = "black"),
      axis.text         = element_text(colour = "black", size = small_size),
      axis.ticks        = element_line(colour = "black"),
      axis.line         = element_line(colour = "black"),
      plot.title        = element_text(hjust = 0.5, face = "bold", size = base_size),
      strip.background  = element_blank(),
      strip.text        = element_text(face = "bold", size = base_size),
      legend.title      = element_text(size = legend_txt + 1),
      legend.text       = element_text(size = legend_txt),
      legend.key.size   = unit(legend_txt * 1.4 * key_scale, "pt"),
      legend.background = element_blank(),
      legend.position   = legend_pos,
      plot.margin       = margin(4, 4, 4, 4)
    )
}

# ── Helpers ───────────────────────────────────────────────────────────────────
# Columnar factor encoding from the frontend: {codes: int[] (0-based), levels: str[]}
decode_factor <- function(f) {
  if (is.null(f)) return(NULL)
  codes <- as.integer(f$codes)
  factor(f$levels[ifelse(codes >= 0L, codes + 1L, NA_integer_)], levels = f$levels)
}

as_num <- function(v) suppressWarnings(as.numeric(v))

# Seurat's AutoPointSize: shrink points as the number of cells grows.
auto_point_size <- function(n) min(1583 / max(n, 1), 1)
point_size <- function(n, auto = auto_point_size(n)) {
  ps <- opt$point_size
  if (is.null(ps) || length(ps) == 0 || is.na(ps)) auto else as.numeric(ps)
}

# Wrap a point layer so that, in vector output, the many thousands of dots are
# embedded as a single raster image at the requested dpi while axes, text and
# legends stay as editable vectors (the usual practice for single-cell figures).
maybe_raster <- function(layer) {
  if (use_raster) ggrastr::rasterise(layer, dpi = dpi, dev = "ragg") else layer
}

okabe_ito <- c("#E69F00", "#56B4E9", "#009E73", "#F0E442",
               "#0072B2", "#D55E00", "#CC79A7", "#000000")

group_colours <- function(levels, web_colours) {
  n <- length(levels)
  if (palette == "okabe_ito" && n <= length(okabe_ito)) {
    return(setNames(okabe_ito[seq_len(n)], levels))
  }
  if (palette == "web" && !is.null(web_colours)) {
    cols <- unlist(web_colours[levels])
    # The web palette cycles after 12 colours; a figure must not reuse a colour
    # for two groups, so fall back to evenly spaced hues in that case.
    if (length(cols) == n && !anyDuplicated(cols)) return(setNames(cols, levels))
  }
  setNames(scales::hue_pal()(n), levels)
}

# Columns for a categorical legend: the user's choice, else one column per 18
# entries at the side, or up to 8 entries per row above/below the plot.
legend_ncol <- function(n) {
  if (!is.null(legend_ncol_opt)) return(legend_ncol_opt)
  if (legend_pos %in% c("top", "bottom")) return(min(n, 8L))
  max(1L, ceiling(n / 18))
}
legend_dot <- function() legend_txt / 2.5 * key_scale   # dot size in a legend key
colourbar <- function(...) {
  thick <- unit(legend_txt * 1.1 * key_scale, "pt")
  long  <- unit(legend_txt * 7 * key_scale, "pt")
  if (legend_pos %in% c("top", "bottom")) {
    guide_colourbar(barwidth = long, barheight = thick, title.vjust = 0.8, ...)
  } else {
    guide_colourbar(barwidth = thick, barheight = long, ...)
  }
}

angle_x <- function(levels) {
  if (length(levels) > 6 || max(nchar(levels), 0) > 3) {
    theme(axis.text.x = element_text(angle = 45, hjust = 1, vjust = 1))
  } else theme()
}

feature_scale <- function(name) {
  # Same ramp as the web Feature Plot: light grey for zero, through to dark blue.
  scale_colour_gradientn(
    name    = name,
    colours = c("#d3d3d3", "#c6dbef", "#6baed6", "#2171b5", "#08306b"),
    values  = c(0, 0.05, 0.2, 0.5, 1),
    guide   = colourbar()
  )
}

centroid_labels <- function(df) {
  # Median position per (panel, group) — matches Seurat's LabelClusters.
  keys <- intersect(c("split", "label"), names(df))
  agg  <- aggregate(df[c("x", "y")], by = df[keys], FUN = median)
  ggrepel::geom_text_repel(
    data = agg, aes(x = x, y = y, label = label), inherit.aes = FALSE,
    size = geom_text_size(small_size), fontface = "bold", family = family,
    colour = "black", bg.colour = "white", bg.r = 0.15,
    min.segment.length = Inf, max.overlaps = Inf, seed = 42
  )
}

embedding_axes <- function(p) {
  p + coord_fixed() +
    labs(x = dat$x_label %||% "Dim_1", y = dat$y_label %||% "Dim_2")
}

# ── Plot builders ─────────────────────────────────────────────────────────────
plot_embedding <- function() {
  df <- data.frame(x = as_num(dat$x), y = as_num(dat$y), group = decode_factor(dat$group))
  df$label <- df$group
  split <- decode_factor(dat$split)
  if (!is.null(split)) df$split <- split
  cols <- group_colours(levels(df$group), dat$colors)

  p <- ggplot(df, aes(x = x, y = y, colour = group)) +
    maybe_raster(geom_point(size = point_size(nrow(df)), shape = 16)) +
    scale_colour_manual(name = dat$legend_title %||% "", values = cols, drop = TRUE) +
    guides(colour = guide_legend(override.aes = list(size = legend_dot()),
                                 ncol = legend_ncol(nlevels(df$group)))) +
    theme_pub()
  if (!is.null(split)) p <- p + facet_wrap(~split, ncol = ncol_opt)
  if (label_grp) p <- p + centroid_labels(df)
  embedding_axes(p)
}

plot_feature <- function() {
  x <- as_num(dat$x); y <- as_num(dat$y)
  split <- decode_factor(dat$split)
  lab   <- decode_factor(dat$label_group)
  feats <- dat$features
  plots <- lapply(names(feats), function(f) {
    df <- data.frame(x = x, y = y, value = as_num(feats[[f]]))
    df$value[is.na(df$value)] <- 0
    if (!is.null(split)) df$split <- split
    if (!is.null(lab))   df$label <- lab
    df <- df[order(df$value), ]          # highest expression drawn on top
    p <- ggplot(df, aes(x = x, y = y, colour = value)) +
      maybe_raster(geom_point(size = point_size(nrow(df)), shape = 16)) +
      feature_scale(dat$legend_title %||% "Expression") +
      ggtitle(f) + theme_pub()
    if (!is.null(split)) p <- p + facet_grid(. ~ split)
    if (label_grp && !is.null(lab)) p <- p + centroid_labels(df)
    embedding_axes(p)
  })
  combine(plots)
}

plot_distribution <- function() {
  kind  <- dat$kind %||% "violin"
  group <- decode_factor(dat$group)
  split <- decode_factor(dat$split)
  feats <- dat$features
  grp_cols   <- group_colours(levels(group), dat$colors)
  split_cols <- if (!is.null(split)) group_colours(levels(split), dat$split_colors) else NULL
  dodge <- position_dodge(width = 0.9)

  plots <- lapply(names(feats), function(f) {
    df <- data.frame(group = group, value = as_num(feats[[f]]))
    if (!is.null(split)) df$split <- split
    df <- df[!is.na(df$group) & !is.na(df$value), ]
    fill_var <- if (!is.null(split)) "split" else "group"
    fill_cols <- if (!is.null(split)) split_cols else grp_cols
    p <- ggplot(df, aes(x = group, y = value, fill = .data[[fill_var]]))
    if (kind == "box") {
      p <- p + geom_boxplot(position = dodge, width = 0.75, outlier.size = 0.3,
                            outlier.stroke = 0, linewidth = base_size / 32)
    } else {
      p <- p +
        geom_violin(position = dodge, scale = "width", trim = TRUE, width = 0.9,
                    linewidth = base_size / 32) +
        geom_boxplot(position = dodge, width = 0.15, fill = "white", outlier.shape = NA,
                     linewidth = base_size / 40, show.legend = FALSE)
    }
    p <- p +
      scale_fill_manual(name = dat$split_title %||% "", values = fill_cols, drop = TRUE) +
      guides(fill = guide_legend(ncol = legend_ncol(length(fill_cols)))) +
      scale_x_discrete(drop = TRUE) +
      labs(x = dat$x_label %||% "", y = dat$y_label %||% "Expression", title = f) +
      theme_pub() + angle_x(levels(droplevels(df$group)))
    if (is.null(split)) p <- p + theme(legend.position = "none")
    p
  })
  combine(plots)
}

plot_heatmap <- function() {
  rows <- dat$rows; cols <- dat$cols
  # jsonlite simplifies a rectangular [[...], ...] into a row-major matrix already;
  # a ragged/null-containing one stays a list of rows.
  z <- dat$z
  if (!is.matrix(z)) z <- do.call(rbind, lapply(z, as_num))
  z <- matrix(as_num(z), nrow = length(rows))
  df <- expand.grid(row = seq_along(rows), col = seq_along(cols))
  df$value <- z[cbind(df$row, df$col)]
  # make.unique: a row name may repeat (e.g. one gene marking two clusters).
  row_ids <- make.unique(rows)
  df$row <- factor(row_ids[df$row], levels = rev(row_ids))
  df$col <- factor(cols[df$col], levels = cols)
  lim <- max(abs(df$value), na.rm = TRUE)
  ggplot(df, aes(x = col, y = row, fill = value)) +
    geom_tile(colour = "white", linewidth = base_size / 40) +
    scale_fill_gradient2(name = dat$legend_title %||% "z-score",
                         low = "#2166ac", mid = "white", high = "#b2182b",
                         midpoint = 0, limits = c(-lim, lim), guide = colourbar()) +
    scale_x_discrete(expand = c(0, 0)) +
    scale_y_discrete(expand = c(0, 0), labels = setNames(rows, row_ids)) +
    labs(x = dat$x_label %||% "", y = dat$y_label %||% "") +
    theme_pub() + angle_x(cols) +
    theme(axis.line = element_blank(), axis.ticks = element_blank(),
          axis.text.y = element_text(face = if (isTRUE(dat$italic_rows)) "italic" else "plain"))
}

plot_volcano <- function() {
  df <- data.frame(gene = dat$gene, x = as_num(dat$log2fc), y = as_num(dat$neglog10p))
  # sig: 1 = significant up, -1 = significant down, 0 = not significant. Older
  # specs without it treat every gene as significant in its direction.
  df$sig <- if (!is.null(dat$sig)) as.integer(dat$sig) else as.integer(sign(df$x))
  df <- df[is.finite(df$x) & is.finite(df$y), ]
  df$direction <- factor(c("down", "ns", "up")[df$sig + 2], levels = c("up", "down", "ns"))
  df <- df[order(df$direction != "ns"), ]          # significant genes drawn on top
  n_up <- sum(df$direction == "up"); n_down <- sum(df$direction == "down")
  up_lab   <- paste0(dat$up_label %||% "Up", " (", n_up, ")")
  down_lab <- paste0(dat$down_label %||% "Down", " (", n_down, ")")
  lab_df <- df[df$gene %in% dat$label, ]
  lim <- max(abs(df$x), 0.1) * 1.1
  fc_cut <- as_num(dat$fc_cut %||% NA)
  p_cut  <- as_num(dat$p_cut %||% NA)               # on the -log10 scale
  cut_lines <- list(
    if (is.finite(fc_cut) && fc_cut > 0)
      geom_vline(xintercept = c(-fc_cut, fc_cut), linetype = "dashed",
                 colour = "grey55", linewidth = base_size / 40),
    if (is.finite(p_cut))
      geom_hline(yintercept = p_cut, linetype = "dashed", colour = "grey55",
                 linewidth = base_size / 40)
  )

  ggplot(df, aes(x = x, y = y, colour = direction)) +
    cut_lines +
    maybe_raster(geom_point(size = point_size(nrow(df), auto = 0.8), shape = 16, stroke = 0,
                            alpha = 0.75)) +
    ggrepel::geom_text_repel(
      data = lab_df, aes(label = gene), size = geom_text_size(small_size - 0.5),
      family = family, fontface = "italic", max.overlaps = Inf, seed = 42,
      segment.size = base_size / 40, segment.colour = "grey40", colour = "black",
      min.segment.length = 0, box.padding = 0.3, show.legend = FALSE
    ) +
    scale_colour_manual(name = NULL,
                        values = c(up = "#d62728", down = "#1f77b4", ns = "grey75"),
                        labels = c(up = up_lab, down = down_lab, ns = "Not significant"),
                        drop = FALSE) +
    guides(colour = guide_legend(override.aes = list(size = legend_dot(), alpha = 1),
                                 ncol = legend_ncol(3L))) +
    scale_x_continuous(limits = c(-lim, lim)) +
    scale_y_continuous(expand = expansion(mult = c(0.01, 0.05))) +
    labs(x = dat$x_label %||% expression(log[2]~"fold change"),
         y = dat$y_label %||% expression(-log[10]~"adjusted p")) +
    theme_pub()
}

plot_dotplot <- function() {
  df <- data.frame(term = dat$term, x = as_num(dat$x), size = as_num(dat$size),
                   colour = as_num(dat$color))
  df <- df[order(df$x), ]
  df$term <- factor(df$term, levels = unique(df$term))
  ggplot(df, aes(x = x, y = term, size = size, colour = colour)) +
    geom_point() +
    scale_colour_gradient(name = dat$color_label %||% "p.adjust",
                          low = "#d62728", high = "#1f77b4",
                          guide = colourbar(reverse = TRUE)) +
    scale_size_continuous(name = dat$size_label %||% "Count", range = c(1, 5)) +
    scale_y_discrete(labels = scales::label_wrap(45)) +
    labs(x = dat$x_label %||% "GeneRatio", y = NULL) +
    theme_pub() +
    theme(panel.grid.major.y = element_line(colour = "grey92", linewidth = base_size / 48))
}

# jsonlite turns a rectangular [[...], ...] into a matrix; one holding nulls
# stays a list of rows.
as_matrix <- function(m, nrow) {
  if (!is.matrix(m)) m <- do.call(rbind, lapply(m, function(r) as_num(sapply(r, function(v) v %||% NA))))
  matrix(as_num(m), nrow = nrow)
}

# Seurat DotPlot: genes along x, groups along y; dot area = percent of cells
# expressing, colour = per-gene scaled mean expression.
plot_marker_dotplot <- function() {
  genes <- dat$genes; groups <- dat$groups
  df <- expand.grid(g = seq_along(genes), k = seq_along(groups))
  pct <- as_matrix(dat$pct, length(genes))
  z   <- as_matrix(dat$z,   length(genes))
  df$pct <- pct[cbind(df$g, df$k)]
  df$z   <- z[cbind(df$g, df$k)]
  # A gene can be a top marker of two clusters; keep each column unique.
  df$gene  <- factor(df$g, levels = seq_along(genes), labels = make.unique(genes))
  df$group <- factor(groups[df$k], levels = rev(groups))
  df <- df[!is.na(df$pct) & df$pct > 0, ]
  ggplot(df, aes(x = gene, y = group, size = pct, colour = z)) +
    geom_point(shape = 16) +
    scale_radius(name = "Percent\nexpressed", range = c(0, 3.2 * key_scale + 0.8),
                 limits = c(0, 100), breaks = c(25, 50, 75, 100)) +
    scale_colour_gradient(name = dat$color_label %||% "Scaled\nexpression",
                          low = "lightgrey", high = "#1f3fbf", guide = colourbar()) +
    scale_x_discrete(labels = genes) +
    labs(x = NULL, y = dat$y_label %||% NULL) +
    theme_pub() +
    theme(axis.text.x = element_text(angle = 90, hjust = 1, vjust = 0.5, face = "italic"),
          panel.grid.major = element_line(colour = "grey94", linewidth = base_size / 48))
}

combine <- function(plots) {
  if (length(plots) == 1) return(plots[[1]])
  wrap_plots(plots, ncol = ncol_opt %||% ceiling(sqrt(length(plots))))
}

# ── Build ─────────────────────────────────────────────────────────────────────
p <- switch(spec$plot_type,
  embedding    = plot_embedding(),
  feature      = plot_feature(),
  distribution = plot_distribution(),
  heatmap      = plot_heatmap(),
  volcano      = plot_volcano(),
  dotplot      = plot_dotplot(),
  marker_dotplot = plot_marker_dotplot(),
  stop("Unknown plot_type: ", spec$plot_type)
)

title <- spec$title %||% ""
if (show_title && nzchar(title)) {
  if (inherits(p, "patchwork")) {
    p <- p + plot_annotation(title = title, theme = theme_pub())
  } else if (is.null(p$labels$title)) {
    p <- p + ggtitle(title)
  } else {
    p <- p + ggtitle(title, subtitle = p$labels$title) +
      theme(plot.subtitle = element_text(hjust = 0.5))
  }
}

# ── Write ─────────────────────────────────────────────────────────────────────
device <- switch(fmt,
  pdf  = grDevices::cairo_pdf,                     # embeds fonts, as journals require
  svg  = svglite::svglite,                         # text stays editable text
  png  = ragg::agg_png,
  # ggsave only passes units/res to devices whose signature declares them.
  tiff = function(filename, width, height, units = "in", res = 300, ...)
    ragg::agg_tiff(filename, width = width, height = height, units = units, res = res,
                   compression = "lzw", ...),
  stop("Unsupported format: ", fmt)
)

tryCatch(
  ggsave(out_path, plot = p, device = device, width = width, height = height,
         units = units, dpi = dpi, bg = "white", limitsize = FALSE),
  error = function(e) {
    msg <- conditionMessage(e)
    if (grepl("viewport|too small|empty raster", msg, ignore.case = TRUE)) {
      msg <- paste0("The figure is too small for its content (", width, " x ", height, " ", units,
                    "). Increase the width/height, reduce the font size, or use fewer columns.")
    }
    cat(toJSON(list(status = "error", error = msg), auto_unbox = TRUE))
    quit(save = "no", status = 1)
  }
)

cat(toJSON(list(status = "ok", format = fmt, width = width, height = height,
                units = units, dpi = dpi, rasterised_points = use_raster),
           auto_unbox = TRUE))
