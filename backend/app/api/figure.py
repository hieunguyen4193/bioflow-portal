"""Publication-quality figure export.

The Explore page draws its plots with Plotly for interactive exploration. For a
paper, the user asks for a figure at an exact physical size and resolution; the
frontend sends the plotted data plus the chosen options here, and the figure is
rendered by R/ggplot2 (render_figure.R) in the pipeline container, not by the
browser.
"""
import json
import os
import re
import shutil
import subprocess
import uuid
from typing import Any, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from starlette.background import BackgroundTask

from app.models.user import User
from app.services.auth import get_current_user
from app.services.presets import EXPLORE_DIR, HOST_EXPLORE
from app.services.r_runner import DOCKER_IMAGE, HOST_SCRIPTS, R_SCRIPTS, parse_json_line

router = APIRouter(prefix="/explore", tags=["explore"])

FIGURES_DIR = os.path.join(EXPLORE_DIR, ".figures")

MEDIA_TYPES = {
    "pdf":  "application/pdf",
    "svg":  "image/svg+xml",
    "png":  "image/png",
    "tiff": "image/tiff",
}
MM_PER_UNIT = {"mm": 1.0, "cm": 10.0, "in": 25.4}

# Bounds: from a small inset panel up to a poster-sized figure, and enough pixels
# for 1200 dpi at double-column width while still refusing memory-exhausting
# requests.
MIN_MM, MAX_MM = 15.0, 1200.0
MAX_PIXELS_PER_SIDE = 30000


class FigureOptions(BaseModel):
    format:          Literal["pdf", "svg", "png", "tiff"] = "pdf"
    width:           float
    height:          float
    units:           Literal["mm", "cm", "in"] = "mm"
    dpi:             int = Field(300, ge=72, le=2400)
    base_size:       float = Field(8, ge=4, le=36)
    font:            Literal["sans", "serif"] = "sans"
    point_size:      Optional[float] = Field(None, gt=0, le=20)
    raster:          bool = True
    ncol:            Optional[int] = Field(None, ge=1, le=20)
    show_title:      bool = True
    legend_position: Literal["right", "bottom", "top", "left", "none"] = "right"
    legend_text_size: Optional[float] = Field(None, ge=3, le=36)   # None = font size - 1
    legend_key_scale: float = Field(1.0, ge=0.25, le=4)
    legend_ncol:      Optional[int] = Field(None, ge=1, le=20)     # None = auto
    label_groups:    bool = True
    palette:         Literal["web", "hue", "okabe_ito"] = "web"


class FigureRequest(BaseModel):
    plot_type: Literal["embedding", "feature", "distribution", "heatmap", "volcano", "dotplot", "marker_dotplot"]
    title:     str = ""
    filename:  str = "figure"
    data:      dict[str, Any]
    options:   FigureOptions


def _validate_size(o: FigureOptions) -> None:
    w_mm = o.width * MM_PER_UNIT[o.units]
    h_mm = o.height * MM_PER_UNIT[o.units]
    for name, v in (("Width", w_mm), ("Height", h_mm)):
        if not (MIN_MM <= v <= MAX_MM):
            raise HTTPException(400, f"{name} must be between {MIN_MM:g} and {MAX_MM:g} mm")
    # Vector formats still rasterise dense point layers at this dpi, so the
    # pixel bound applies to them too.
    px = max(w_mm, h_mm) / 25.4 * o.dpi
    if px > MAX_PIXELS_PER_SIDE:
        raise HTTPException(
            400,
            f"{o.width:g} x {o.height:g} {o.units} at {o.dpi} dpi is {px:,.0f} px on its longest "
            f"side (limit {MAX_PIXELS_PER_SIDE:,}). Lower the dpi or the size.",
        )


def _safe_filename(name: str) -> str:
    name = re.sub(r"[^A-Za-z0-9._-]+", "_", name).strip("._")
    return (name or "figure")[:120]


def _r_error(stdout: str, stderr: str) -> str:
    """render_figure.R prints {"status":"error","error":...} for errors it
    anticipates; anything else surfaces as an R traceback on stderr."""
    for line in stdout.splitlines():
        if line.strip().startswith("{"):
            try:
                msg = parse_json_line(line).get("error")
                if msg:
                    return msg
            except (json.JSONDecodeError, AttributeError):
                pass
    return f"R error:\n{stderr[-3000:]}"


@router.post("/figure")
def render_figure(req: FigureRequest, current_user: User = Depends(get_current_user)):
    # A plain `def` endpoint: FastAPI runs it in a worker thread, so the few
    # seconds R takes don't block the event loop for other requests.
    _validate_size(req.options)

    workdir = os.path.join(FIGURES_DIR, uuid.uuid4().hex)
    os.makedirs(workdir, exist_ok=True)
    fmt = req.options.format
    spec_path = os.path.join(workdir, "spec.json")
    out_path  = os.path.join(workdir, f"figure.{fmt}")
    try:
        with open(spec_path, "w") as f:
            json.dump(
                {"plot_type": req.plot_type, "title": req.title,
                 "data": req.data, "options": req.options.model_dump()},
                f,
            )
        cmd = [
            "docker", "run", "--rm",
            "-v", f"{HOST_EXPLORE}:{EXPLORE_DIR}",
            "-v", f"{HOST_SCRIPTS}:{R_SCRIPTS}",
            DOCKER_IMAGE,
            "Rscript", "--vanilla", os.path.join(R_SCRIPTS, "render_figure.R"),
            spec_path, out_path,
        ]
        try:
            result = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
        except subprocess.TimeoutExpired:
            raise HTTPException(504, "Figure rendering timed out (5 min)")
        if result.returncode != 0 or not os.path.exists(out_path):
            raise HTTPException(500, _r_error(result.stdout, result.stderr))
    except BaseException:
        shutil.rmtree(workdir, ignore_errors=True)
        raise

    return FileResponse(
        out_path,
        media_type=MEDIA_TYPES[fmt],
        filename=f"{_safe_filename(req.filename)}.{fmt}",
        background=BackgroundTask(shutil.rmtree, workdir, ignore_errors=True),
    )
