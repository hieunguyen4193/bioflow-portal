"""Interactive exploration API — upload a Seurat RDS and explore it."""
import hashlib
import json
import os
import re
import shutil
import subprocess
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import get_db
from app.core.security import decode_token
from app.models.user import User
from app.services.auth import get_current_user
from app.services.expr_cache import (
    _expr_caches, _cache_building,
    cache_base_for as _cache_base_for,
    load_expr_cache as _load_expr_cache,
    build_expr_cache_bg as _build_expr_cache_bg,
)
from app.services.presets import EXPLORE_DIR, HOST_EXPLORE, PRESETS_DIR, list_project_names
from app.services.project_access import accessible_project_names, user_has_project_access
from app.services.r_runner import (
    DOCKER_IMAGE, HOST_SCRIPTS, R_SCRIPTS,
    parse_json_line as _parse_json_line,
    run_r as _run_r,
)

router = APIRouter(prefix="/explore", tags=["explore"])

_sessions: dict[str, str] = {}        # session_id → rds_path
_session_labels: dict[str, str] = {}  # session_id → human-readable source label (project/file)
_session_owners: dict[str, str] = {}  # session_id → user_id that created it
_session_presets: dict[str, str] = {} # session_id → preset project (only for preset-loaded sessions)
_pathway_tasks: dict[str, dict] = {}
_dge_tasks: dict[str, dict] = {}
_subcluster_tasks: dict[str, dict] = {}
_recluster_tasks: dict[str, dict] = {}
_module_score_tasks: dict[str, dict] = {}


def _require_session_owner(session_id: str, current_user: User) -> None:
    """Sessions are created by one user (preset load / upload) — anyone else,
    admins excluded, must not be able to poke another user's session_id even
    though it's an unguessable UUID (defense in depth)."""
    owner = _session_owners.get(session_id)
    if owner is not None and owner != current_user.id and not current_user.is_admin:
        raise HTTPException(403, "Not authorized to access this session")


def _require_task_owner(task: Optional[dict], current_user: User) -> None:
    if task is not None:
        owner = task.get("owner")
        if owner is not None and owner != current_user.id and not current_user.is_admin:
            raise HTTPException(403, "Not authorized to access this task")


# ── DGE result cache ──────────────────────────────────────────────────────────
# Cached on disk per rds_path, keyed by the parameters that actually change the
# FindMarkers/FindAllMarkers computation (assay, slot, group/idents, test, TCR/BCR
# removal). p-val/logFC thresholds do NOT affect the R computation — they are
# display-time filters — so they are stored as metadata only, not part of the key.
def _dge_cache_dir_for(rds_path: str) -> str:
    key = hashlib.md5(rds_path.encode()).hexdigest()[:16]
    d = os.path.join(EXPLORE_DIR, f".dge_cache_{key}")
    os.makedirs(d, exist_ok=True)
    return d


def _dge_cache_key(mode: str, group_by: str, assay: str, slot: str, test_use: str,
                    ident1: list[str], ident2: list[str], rm_tcr: bool, rm_bcr: bool,
                    min_pct: float, subset_by: str = "", subset_values: Optional[list[str]] = None) -> str:
    payload = {
        "mode": mode, "group_by": group_by, "assay": assay, "slot": slot,
        "test_use": test_use, "ident1": sorted(ident1), "ident2": sorted(ident2),
        "rm_tcr": rm_tcr, "rm_bcr": rm_bcr, "min_pct": min_pct,
    }
    # Only added when set, so keys for existing (unsubsetted) cache entries stay unchanged.
    if subset_by and subset_values:
        payload["subset_by"] = subset_by
        payload["subset_values"] = sorted(subset_values)
    return hashlib.md5(json.dumps(payload, sort_keys=True).encode()).hexdigest()[:20]


def _read_dge_cache_entry(rds_path: str, cache_key: str) -> Optional[dict]:
    path = os.path.join(_dge_cache_dir_for(rds_path), f"{cache_key}.json")
    if not os.path.exists(path):
        return None
    try:
        return json.loads(Path(path).read_text())
    except Exception:
        return None


def _write_dge_cache_entry(rds_path: str, cache_key: str, entry: dict) -> None:
    path = os.path.join(_dge_cache_dir_for(rds_path), f"{cache_key}.json")
    Path(path).write_text(json.dumps(entry))


def _list_dge_cache(rds_path: str) -> list[dict]:
    entries = []
    for p in sorted(Path(_dge_cache_dir_for(rds_path)).glob("*.json")):
        try:
            entry = json.loads(p.read_text())
        except Exception:
            continue
        entries.append({k: v for k, v in entry.items() if k != "result"})
    entries.sort(key=lambda e: e.get("created_at", ""), reverse=True)
    return entries


def _delete_dge_cache_entry(rds_path: str, cache_key: str) -> bool:
    path = os.path.join(_dge_cache_dir_for(rds_path), f"{cache_key}.json")
    if not os.path.exists(path):
        return False
    os.remove(path)
    return True


# ── Sub-clustering result cache ────────────────────────────────────────────────
# Same filesystem-JSON pattern as the DGE cache above, but each entry also owns a
# sibling .rds file (the re-clustered Seurat subset) that "Load" and "Download"
# both point back to — unlike DGE, the whole point here is to hand the user back
# a Seurat object, not just a results table.
def _subcluster_cache_dir_for(rds_path: str) -> str:
    key = hashlib.md5(rds_path.encode()).hexdigest()[:16]
    d = os.path.join(EXPLORE_DIR, f".subcluster_cache_{key}")
    os.makedirs(d, exist_ok=True)
    return d


def _subcluster_cache_key(group_by: str, clusters: list[str], use_sctransform: bool,
                          vars_to_regress: str, num_pca: int, num_pcs_umap: int,
                          num_pcs_cluster: int, cluster_resolution: float,
                          rm_tcr: bool, rm_bcr: bool,
                          integration: str = "none", batch_col: str = "name") -> str:
    payload = {
        "group_by": group_by, "clusters": sorted(clusters),
        "use_sctransform": use_sctransform, "vars_to_regress": vars_to_regress,
        "num_pca": num_pca, "num_pcs_umap": num_pcs_umap, "num_pcs_cluster": num_pcs_cluster,
        "cluster_resolution": cluster_resolution, "rm_tcr": rm_tcr, "rm_bcr": rm_bcr,
    }
    # Only part of the key when integrating, so results cached before the
    # integration option existed (always unintegrated) still match "none".
    if integration != "none":
        payload["integration"] = integration
        payload["batch_col"] = batch_col
    return hashlib.md5(json.dumps(payload, sort_keys=True).encode()).hexdigest()[:20]


def _read_subcluster_cache_entry(rds_path: str, cache_key: str) -> Optional[dict]:
    path = os.path.join(_subcluster_cache_dir_for(rds_path), f"{cache_key}.json")
    if not os.path.exists(path):
        return None
    try:
        return json.loads(Path(path).read_text())
    except Exception:
        return None


def _write_subcluster_cache_entry(rds_path: str, cache_key: str, entry: dict) -> None:
    path = os.path.join(_subcluster_cache_dir_for(rds_path), f"{cache_key}.json")
    Path(path).write_text(json.dumps(entry))


def _list_subcluster_cache(rds_path: str) -> list[dict]:
    entries = []
    for p in sorted(Path(_subcluster_cache_dir_for(rds_path)).glob("*.json")):
        try:
            entry = json.loads(p.read_text())
        except Exception:
            continue
        entries.append({k: v for k, v in entry.items() if k != "result"})
    entries.sort(key=lambda e: e.get("created_at", ""), reverse=True)
    return entries


def _delete_subcluster_cache_entry(rds_path: str, cache_key: str) -> bool:
    path = os.path.join(_subcluster_cache_dir_for(rds_path), f"{cache_key}.json")
    if not os.path.exists(path):
        return False
    entry = _read_subcluster_cache_entry(rds_path, cache_key)
    os.remove(path)
    if entry and entry.get("rds_path") and os.path.exists(entry["rds_path"]):
        try:
            os.remove(entry["rds_path"])
        except OSError:
            pass
    return True


# ── Pathway result cache ──────────────────────────────────────────────────────
# Same filesystem-JSON pattern as the DGE cache. Keyed by the gene list's contents
# plus every parameter the R script uses (species, p-value cutoff — clusterProfiler's
# pvalueCutoff, so it changes the result — methods, databases, MSigDB collections).
def _pathway_cache_dir_for(rds_path: str) -> str:
    key = hashlib.md5(rds_path.encode()).hexdigest()[:16]
    d = os.path.join(EXPLORE_DIR, f".pathway_cache_{key}")
    os.makedirs(d, exist_ok=True)
    return d


def _pathway_cache_key(rows: list[dict], species: str, pval_cutoff: float, methods: list[str],
                       databases: list[str], msigdb_collections: list[str]) -> str:
    payload = {
        "genes": hashlib.md5(json.dumps(rows, sort_keys=True).encode()).hexdigest(),
        "species": species, "pval_cutoff": pval_cutoff, "methods": sorted(methods),
        "databases": sorted(databases), "msigdb_collections": sorted(msigdb_collections),
    }
    return hashlib.md5(json.dumps(payload, sort_keys=True).encode()).hexdigest()[:20]


def _read_pathway_cache_entry(rds_path: str, cache_key: str) -> Optional[dict]:
    path = os.path.join(_pathway_cache_dir_for(rds_path), f"{cache_key}.json")
    if not os.path.exists(path):
        return None
    try:
        return json.loads(Path(path).read_text())
    except Exception:
        return None


def _write_pathway_cache_entry(rds_path: str, cache_key: str, entry: dict) -> None:
    path = os.path.join(_pathway_cache_dir_for(rds_path), f"{cache_key}.json")
    Path(path).write_text(json.dumps(entry))


def _list_pathway_cache(rds_path: str) -> list[dict]:
    entries = []
    for p in sorted(Path(_pathway_cache_dir_for(rds_path)).glob("*.json")):
        try:
            entry = json.loads(p.read_text())
        except Exception:
            continue
        entries.append({k: v for k, v in entry.items() if k != "result"})
    entries.sort(key=lambda e: e.get("created_at", ""), reverse=True)
    return entries


def _delete_pathway_cache_entry(rds_path: str, cache_key: str) -> bool:
    path = os.path.join(_pathway_cache_dir_for(rds_path), f"{cache_key}.json")
    if not os.path.exists(path):
        return False
    os.remove(path)
    return True


# ── Presets ─────────────────────────────────────────────────────────────────
@router.get("/presets")
async def list_presets(
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    os.makedirs(PRESETS_DIR, exist_ok=True)
    allowed = set(await accessible_project_names(db, current_user, list_project_names()))
    projects = []
    for project_dir in sorted(Path(PRESETS_DIR).iterdir()):
        if not project_dir.is_dir() or project_dir.name not in allowed:
            continue
        files = sorted(project_dir.glob("*.rds"), key=lambda p: p.name)
        if not files:
            continue
        projects.append({
            "project": project_dir.name,
            "files": [
                {"name": p.stem, "filename": p.name, "size_mb": round(p.stat().st_size / 1024 / 1024, 1)}
                for p in files
            ],
        })
    return projects


@router.get("/presets/download")
async def download_preset(
    project: str,
    filename: str,
    token: str = Query(...),
    db: AsyncSession = Depends(get_db),
):
    """Stream a preset .rds file to the browser.

    Preset objects are often several GB, so the frontend points a plain <a href>
    at this endpoint and the browser streams the file to disk, instead of
    buffering it in memory as a blob. A plain link can't send an Authorization
    header, so the JWT comes in as a query param."""
    username = decode_token(token)
    if not username:
        raise HTTPException(401, "Invalid token")
    user = (await db.execute(select(User).where(User.username == username))).scalar_one_or_none()
    if not user or not user.is_active:
        raise HTTPException(401, "User not found")

    if "/" in project or "\\" in project or "/" in filename or "\\" in filename or not filename.endswith(".rds"):
        raise HTTPException(400, "Invalid path")
    if not await user_has_project_access(db, user, project):
        raise HTTPException(403, "You do not have access to this project")

    root = os.path.realpath(PRESETS_DIR)
    rds_path = os.path.realpath(os.path.join(root, project, filename))
    if not rds_path.startswith(root + os.sep):
        raise HTTPException(403, "Access denied")
    if not os.path.isfile(rds_path):
        raise HTTPException(404, "Preset file not found")
    return FileResponse(rds_path, media_type="application/octet-stream", filename=filename)


class PresetLoadRequest(BaseModel):
    project: str
    filename: str


@router.post("/presets/load")
async def load_preset(
    req: PresetLoadRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    if "/" in req.project or "\\" in req.project or "/" in req.filename or "\\" in req.filename:
        raise HTTPException(400, "Invalid path")
    if not await user_has_project_access(db, current_user, req.project):
        raise HTTPException(403, "You do not have access to this project")
    rds_path = os.path.join(PRESETS_DIR, req.project, req.filename)
    if not os.path.exists(rds_path) or not req.filename.endswith(".rds"):
        raise HTTPException(400, "Preset file not found")
    session_id = str(uuid.uuid4())
    _sessions[session_id] = rds_path
    _session_labels[session_id] = f"{req.project}/{req.filename}"
    _session_owners[session_id] = current_user.id
    _session_presets[session_id] = req.project
    cache_base = _cache_base_for(rds_path)
    data = _run_r("extract_seurat.R", [rds_path], timeout=180)
    data["session_id"] = session_id
    data["preset_project"] = req.project
    data["preset_name"] = Path(req.filename).stem
    data["dge_cache"] = _list_dge_cache(rds_path)
    data["subcluster_cache"] = _list_subcluster_cache(rds_path)
    data["pathway_cache"] = _list_pathway_cache(rds_path)
    assays = data.get("assays") or []
    default_assay = next((a for a in assays if a == "RNA"), assays[0] if assays else None)
    if default_assay:
        threading.Thread(
            target=_build_expr_cache_bg,
            args=(rds_path, cache_base, default_assay, "data"),
            daemon=True,
        ).start()
    return JSONResponse(data)


# ── Cache listing ───────────────────────────────────────────────────────────
@router.get("/cache-list")
async def list_expr_cache(session_id: str, current_user: User = Depends(get_current_user)):
    """List cached expression (assay, slot) pairs on disk for this session's RDS file."""
    rds_path = _sessions.get(session_id)
    if not rds_path:
        raise HTTPException(404, "Session not found")
    _require_session_owner(session_id, current_user)

    cache_base = _cache_base_for(rds_path)
    parent = Path(cache_base).parent
    prefix = Path(cache_base).name + "_"

    entries = []
    for meta_path in sorted(parent.glob(f"{prefix}*.json")):
        bin_path = meta_path.with_suffix(".bin")
        if not bin_path.exists():
            continue
        try:
            meta = json.loads(meta_path.read_text())
        except Exception:
            continue
        assay_name = meta.get("assay")
        slot_name  = meta.get("slot")
        if not assay_name or not slot_name:
            continue
        entries.append({
            "assay":      assay_name,
            "slot":       slot_name,
            "size_bytes": bin_path.stat().st_size,
        })
    return JSONResponse(entries)


# ── Cache status ────────────────────────────────────────────────────────────
@router.get("/cache-status")
async def get_cache_status(
    session_id: str,
    assay: Optional[str] = None,
    slot: Optional[str] = None,
    current_user: User = Depends(get_current_user),
):
    rds_path = _sessions.get(session_id)
    if not rds_path:
        raise HTTPException(404, "Session not found")
    _require_session_owner(session_id, current_user)
    cache = _expr_caches.get(rds_path, {})
    if assay and slot:
        if cache.get((assay, slot)):
            return JSONResponse({"status": "ready"})
        if (rds_path, assay, slot) in _cache_building:
            return JSONResponse({"status": "building"})
    elif cache:
        return JSONResponse({"status": "ready"})
    return JSONResponse({"status": "not_cached"})


class CacheBuildRequest(BaseModel):
    session_id: str
    assay:      str
    slot:       str


@router.post("/cache-build")
async def start_cache_build(req: CacheBuildRequest, current_user: User = Depends(get_current_user)):
    rds_path = _sessions.get(req.session_id)
    if not rds_path or not os.path.exists(rds_path):
        raise HTTPException(404, "Session not found — please re-upload your file")
    _require_session_owner(req.session_id, current_user)

    label = f"{req.assay}/{req.slot}"

    if _expr_caches.get(rds_path, {}).get((req.assay, req.slot)):
        return JSONResponse({"status": "exists", "message": f"Cache for {label} already exists — not running again."})

    cache_key = (rds_path, req.assay, req.slot)
    if cache_key in _cache_building:
        return JSONResponse({"status": "building", "message": f"Cache for {label} is already being built."})

    cache_base = _cache_base_for(rds_path)
    bin_path = Path(f"{cache_base}_{req.assay}_{req.slot}.bin")
    if bin_path.exists():
        _load_expr_cache(rds_path, cache_base)
        return JSONResponse({"status": "exists", "message": f"Cache for {label} already exists — not running again."})

    threading.Thread(
        target=_build_expr_cache_bg,
        args=(rds_path, cache_base, req.assay, req.slot),
        daemon=True,
    ).start()
    return JSONResponse({"status": "started", "message": f"Started caching expression data for {label}…"})


@router.delete("/cache")
async def delete_expr_cache(
    session_id: str,
    assay: Optional[str] = None,
    slot: Optional[str] = None,
    current_user: User = Depends(get_current_user),
):
    """Delete cached expression .bin/.json files for a session.
    With assay+slot, removes just that pair; without, removes every pair for the session.
    """
    rds_path = _sessions.get(session_id)
    if not rds_path:
        raise HTTPException(404, "Session not found")
    _require_session_owner(session_id, current_user)

    cache_base = _cache_base_for(rds_path)
    parent = Path(cache_base).parent
    prefix = Path(cache_base).name + "_"

    if assay and slot:
        paths = [parent / f"{prefix}{assay}_{slot}.bin", parent / f"{prefix}{assay}_{slot}.json"]
        _expr_caches.get(rds_path, {}).pop((assay, slot), None)
    else:
        paths = list(parent.glob(f"{prefix}*.bin")) + list(parent.glob(f"{prefix}*.json"))
        _expr_caches.pop(rds_path, None)

    removed = 0
    for path in paths:
        if path.exists():
            path.unlink()
            removed += 1

    return JSONResponse({"status": "deleted", "removed": removed})


# ── Upload ──────────────────────────────────────────────────────────────────
@router.post("/upload")
async def upload_rds(file: UploadFile = File(...), current_user: User = Depends(get_current_user)):
    if not (file.filename or "").endswith(".rds"):
        raise HTTPException(400, "Only .rds files are supported")

    session_id = str(uuid.uuid4())
    rds_path   = os.path.join(EXPLORE_DIR, f"{session_id}.rds")
    os.makedirs(EXPLORE_DIR, exist_ok=True)

    content = await file.read()
    with open(rds_path, "wb") as f:
        f.write(content)

    data = open_rds_session(rds_path, file.filename or os.path.basename(rds_path),
                            current_user.id, session_id=session_id)
    return JSONResponse(data)


def open_rds_session(rds_path: str, label: str, owner_id: str,
                     session_id: Optional[str] = None) -> dict:
    """Register a session for an .rds already on local disk, read its metadata
    and start building the expression cache. Used by uploads and remote-storage
    loads. Raises HTTPException if the R extraction fails."""
    session_id = session_id or str(uuid.uuid4())
    data = _run_r("extract_seurat.R", [rds_path], timeout=600)
    _sessions[session_id] = rds_path
    _session_labels[session_id] = label
    _session_owners[session_id] = owner_id
    data["session_id"] = session_id
    data["dge_cache"] = _list_dge_cache(rds_path)
    data["subcluster_cache"] = _list_subcluster_cache(rds_path)
    data["pathway_cache"] = _list_pathway_cache(rds_path)
    assays = data.get("assays") or []
    default_assay = next((a for a in assays if a == "RNA"), assays[0] if assays else None)
    if default_assay:
        threading.Thread(
            target=_build_expr_cache_bg,
            args=(rds_path, _cache_base_for(rds_path), default_assay, "data"),
            daemon=True,
        ).start()
    return data


# ── Gene expression ─────────────────────────────────────────────────────────
class GeneRequest(BaseModel):
    session_id: str
    genes:      str
    assay:      str = "RNA"
    slot:       str = "data"


@router.post("/gene")
async def get_gene_expression(req: GeneRequest, current_user: User = Depends(get_current_user)):
    rds_path = _sessions.get(req.session_id)
    if not rds_path or not os.path.exists(rds_path):
        raise HTTPException(404, "Session not found — please re-upload your file")
    _require_session_owner(req.session_id, current_user)

    # Fast path: numpy memmap, no Docker
    cache = _expr_caches.get(rds_path, {}).get((req.assay, req.slot))
    if cache:
        genes      = [g.strip() for g in req.genes.split(",")]
        expression = {}
        for gene in genes:
            idx = cache["gene_idx"].get(gene)
            if idx is not None:
                expression[gene] = cache["mat"][idx].tolist()
        return JSONResponse({"cells": cache["cells"], "expression": expression})

    # Cache miss for this (assay, slot) pair — kick off a background build.
    cache_base = _cache_base_for(rds_path)
    threading.Thread(
        target=_build_expr_cache_bg,
        args=(rds_path, cache_base, req.assay, req.slot),
        daemon=True,
    ).start()

    # Fallback: Docker+R while cache builds (errors propagate as HTTP 500)
    data = _run_r("get_expression.R", [rds_path, req.genes, req.assay, req.slot], timeout=120)
    return JSONResponse(data)


# ── Per-group gene summary (marker dot plot / heatmap) ───────────────────────
class GeneSummaryRequest(BaseModel):
    session_id: str
    genes:      list[str]
    assay:      str = "RNA"
    slot:       str = "data"
    # Group of every cell, as integer codes into `levels` (-1 = no group), in the
    # order of the session's metadata cells. `probe` holds a few (index, cell name)
    # pairs to confirm that order matches the expression matrix; when it doesn't,
    # the client resends with the full `cells` list.
    groups:     list[int]
    levels:     list[str]
    probe:      dict[int, str] = {}
    cells:      Optional[list[str]] = None


@router.post("/gene-summary")
def gene_summary(req: GeneSummaryRequest, current_user: User = Depends(get_current_user)):
    """Seurat DotPlot statistics per gene and group: mean expression (on the
    linear scale for the log-normalised `data` slot, as Seurat does), percent of
    cells expressing, and the per-gene z-score of log1p(mean) across groups
    clipped to [-2.5, 2.5] (Seurat's default col.min/col.max)."""
    import numpy as np

    rds_path = _sessions.get(req.session_id)
    if not rds_path or not os.path.exists(rds_path):
        raise HTTPException(404, "Session not found — please re-upload your file")
    _require_session_owner(req.session_id, current_user)
    if not req.genes:
        raise HTTPException(400, "No genes given")
    if len(req.genes) > 500:
        raise HTTPException(400, "At most 500 genes")
    if len(req.levels) == 0 or len(req.levels) > 500:
        raise HTTPException(400, "Between 1 and 500 groups")

    cache = _expr_caches.get(rds_path, {}).get((req.assay, req.slot))
    if cache:
        mat_cells = cache["cells"]
        found = [g for g in req.genes if g in cache["gene_idx"]]
        X = np.asarray(cache["mat"][[cache["gene_idx"][g] for g in found]], dtype=np.float64) \
            if found else np.zeros((0, len(mat_cells)))
    else:
        threading.Thread(
            target=_build_expr_cache_bg,
            args=(rds_path, _cache_base_for(rds_path), req.assay, req.slot),
            daemon=True,
        ).start()
        data = _run_r("get_expression.R", [rds_path, ",".join(req.genes), req.assay, req.slot], timeout=300)
        mat_cells = data["cells"]
        expr = data.get("expression") or {}
        found = [g for g in req.genes if g in expr]
        X = np.array([expr[g] for g in found], dtype=np.float64) if found \
            else np.zeros((0, len(mat_cells)))
    if not found:
        raise HTTPException(400, "None of the genes were found in this assay")

    codes = np.asarray(req.groups, dtype=np.int64)
    if req.cells is not None:
        if len(req.cells) != len(codes):
            raise HTTPException(400, "cells and groups differ in length")
        pos = {c: i for i, c in enumerate(req.cells)}
        aligned = np.full(len(mat_cells), -1, dtype=np.int64)
        for j, c in enumerate(mat_cells):
            i = pos.get(c)
            if i is not None:
                aligned[j] = codes[i]
        codes = aligned
    else:
        same = len(codes) == len(mat_cells) and all(
            0 <= int(i) < len(mat_cells) and mat_cells[int(i)] == name for i, name in req.probe.items())
        if not same:
            raise HTTPException(409, "Cell order differs from the expression matrix; resend with cells")

    lin = np.expm1(X) if req.slot == "data" else X
    n_lv = len(req.levels)
    avg = np.full((len(found), n_lv), np.nan)
    pct = np.zeros((len(found), n_lv))
    n_cells = []
    for k in range(n_lv):
        m = codes == k
        n_cells.append(int(m.sum()))
        if m.any():
            avg[:, k] = lin[:, m].mean(axis=1)
            pct[:, k] = (X[:, m] > 0).mean(axis=1) * 100

    base = np.log1p(np.clip(avg, 0, None)) if req.slot == "data" else avg
    mu = np.nanmean(base, axis=1, keepdims=True)
    sd = np.nanstd(base, axis=1, ddof=1, keepdims=True) if n_lv > 1 else np.ones_like(mu)
    sd[~np.isfinite(sd) | (sd == 0)] = 1
    z = np.clip((base - mu) / sd, -2.5, 2.5)

    def clean(a):
        return [[None if not np.isfinite(v) else round(float(v), 4) for v in row] for row in a]

    return JSONResponse({
        "genes": found, "levels": req.levels, "n_cells": n_cells,
        "avg": clean(avg), "pct": clean(pct), "z": clean(z),
    })


# ── DGE ─────────────────────────────────────────────────────────────────────
class DGERequest(BaseModel):
    session_id: str
    mode:       str = "clusters"
    group_by:   str = "seurat_clusters"
    assay:      str = "RNA"
    slot:       str = "data"
    test_use:   str = "wilcox"
    ident1:     Optional[str] = None
    ident2:     Optional[str] = None
    # "conditions2" mode only: comma-separated values of subset_by to restrict cells
    # to (e.g. one cluster) before comparing ident1 vs ident2 on group_by.
    subset_by:     Optional[str] = None
    subset_values: Optional[str] = None
    rm_tcr:     bool = True
    rm_bcr:     bool = True
    # Real FindMarkers/FindAllMarkers parameter — affects which genes are tested,
    # so (unlike pval/logfc below) it's part of the cache key.
    min_pct:    float = 0.01
    # Display-time filters only — do not affect the FindMarkers computation, so
    # they are not part of the cache key. Stored alongside the result purely so
    # the cached-results panel can show what thresholds were last used.
    pval_cutoff:  float = 0.05
    logfc_cutoff: float = 0.25


def _write_dge_result(req: "DGERequest", rds_path: str, cache_key: str, result: dict) -> None:
    markers = result.get("markers", [])
    n_significant = sum(
        1 for m in markers
        if m.get("p_val_adj") is not None and m.get("avg_log2FC") is not None
        and float(m["p_val_adj"]) <= req.pval_cutoff and abs(float(m["avg_log2FC"])) >= req.logfc_cutoff
    )
    entry = {
        "cache_key":     cache_key,
        "created_at":    datetime.now(timezone.utc).isoformat(),
        "source_label":  _session_labels.get(req.session_id, os.path.basename(rds_path)),
        "mode":          req.mode,
        "group_by":      req.group_by,
        "assay":         req.assay,
        "slot":          req.slot,
        "test_use":      req.test_use,
        "ident1":        req.ident1 or None,
        "ident2":        req.ident2 or None,
        "subset_by":     req.subset_by or None,
        "subset_values": req.subset_values or None,
        "rm_tcr":        req.rm_tcr,
        "rm_bcr":        req.rm_bcr,
        "min_pct":       req.min_pct,
        "pval_cutoff":   req.pval_cutoff,
        "logfc_cutoff":  req.logfc_cutoff,
        "species":       result.get("species", "unknown"),
        "n_markers":     len(markers),
        "n_significant": n_significant,
        "result":        result,
    }
    _write_dge_cache_entry(rds_path, cache_key, entry)


def _run_dge_background(task_id: str, req: "DGERequest", rds_path: str, cache_key: str) -> None:
    # Named so cancel can `docker kill` the container directly — killing just the
    # local `docker run` client process (proc.kill()) detaches from the log stream
    # but does not reliably stop the container itself, since --rm/no -d means the
    # CLI can't forward the signal to the daemon once its own process is gone.
    container_name = f"dge-{task_id}"
    container_script = os.path.join(R_SCRIPTS, "run_dge.R")
    cmd = [
        "docker", "run", "--rm", "--name", container_name,
        "-v", f"{HOST_EXPLORE}:{EXPLORE_DIR}",
        "-v", f"{HOST_SCRIPTS}:{R_SCRIPTS}",
        DOCKER_IMAGE,
        "Rscript", "--vanilla", container_script,
        rds_path, req.mode, req.group_by, req.assay, req.slot, req.test_use,
        req.ident1 or "", req.ident2 or "",
        "true" if req.rm_tcr else "false",
        "true" if req.rm_bcr else "false",
        str(req.min_pct),
        req.subset_by or "", req.subset_values or "",
    ]
    proc = None
    try:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        _dge_tasks[task_id]["proc"] = proc
        stdout_chunks = []
        for line in proc.stdout:
            if _dge_tasks[task_id].get("status") == "cancelled":
                proc.kill()
                return
            stdout_chunks.append(line)
            _dge_tasks[task_id]["log"] = "".join(stdout_chunks)
        proc.wait(timeout=600)

        if _dge_tasks[task_id].get("status") == "cancelled":
            return
        full_output = "".join(stdout_chunks)
        json_line = next((l for l in full_output.splitlines() if l.strip().startswith(("{", "["))), None)
        if proc.returncode != 0 or not json_line:
            _dge_tasks[task_id].update({"status": "error", "error": full_output[-3000:]})
            return
        r = _parse_json_line(json_line)
        result = {
            "markers":      r.get("markers", []),
            "excluded_tcr": r.get("excluded_tcr", []),
            "excluded_bcr": r.get("excluded_bcr", []),
            "species":      r.get("species", "unknown"),
        }
        _write_dge_result(req, rds_path, cache_key, result)
        _dge_tasks[task_id].update({"status": "done", "result": result, "cache_key": cache_key})
    except subprocess.TimeoutExpired:
        if proc:
            proc.kill()
        _dge_tasks[task_id].update({"status": "error", "error": "DGE run timed out (10 min)"})
    except Exception as exc:
        _dge_tasks[task_id].update({"status": "error", "error": str(exc)})
    finally:
        _dge_tasks[task_id].pop("proc", None)


@router.post("/dge/start")
async def start_dge(req: DGERequest, current_user: User = Depends(get_current_user)):
    rds_path = _sessions.get(req.session_id)
    if not rds_path or not os.path.exists(rds_path):
        raise HTTPException(404, "Session not found — please re-upload your file")
    _require_session_owner(req.session_id, current_user)

    ident1_list = [s.strip() for s in (req.ident1 or "").split(",") if s.strip()]
    ident2_list = [s.strip() for s in (req.ident2 or "").split(",") if s.strip()]
    subset_list = [s.strip() for s in (req.subset_values or "").split(",") if s.strip()]
    if req.mode == "conditions2" and (not req.subset_by or not subset_list):
        raise HTTPException(400, "Subset column and at least one subset value are required")
    cache_key = _dge_cache_key(req.mode, req.group_by, req.assay, req.slot, req.test_use,
                               ident1_list, ident2_list, req.rm_tcr, req.rm_bcr, req.min_pct,
                               req.subset_by or "", subset_list)

    cached_entry = _read_dge_cache_entry(rds_path, cache_key)
    if cached_entry:
        result = cached_entry["result"]
        _write_dge_result(req, rds_path, cache_key, result)  # refresh pval/logfc metadata
        return JSONResponse({**result, "cache_key": cache_key, "cached": True})

    task_id = str(uuid.uuid4())
    _dge_tasks[task_id] = {"status": "running", "owner": current_user.id}
    thread = threading.Thread(target=_run_dge_background, args=(task_id, req, rds_path, cache_key), daemon=True)
    thread.start()
    return JSONResponse({"cached": False, "task_id": task_id})


@router.get("/dge/{task_id}")
async def get_dge_status(task_id: str, current_user: User = Depends(get_current_user)):
    task = _dge_tasks.get(task_id)
    if task is None:
        raise HTTPException(404, "Task not found")
    _require_task_owner(task, current_user)
    response = {"status": task.get("status"), "log": task.get("log", "")}
    if task.get("status") == "done":
        response.update(task.get("result", {}))
        response["cache_key"] = task.get("cache_key")
    if task.get("status") == "error":
        response["error"] = task.get("error")
    return JSONResponse(response)


@router.post("/dge/{task_id}/cancel")
async def cancel_dge(task_id: str, current_user: User = Depends(get_current_user)):
    task = _dge_tasks.get(task_id)
    if task is None:
        raise HTTPException(404, "Task not found")
    _require_task_owner(task, current_user)
    if task.get("status") != "running":
        raise HTTPException(400, "Task is not running")
    task.update({"status": "cancelled"})
    proc = task.get("proc")
    if proc:
        proc.kill()
    # proc.kill() only stops the local `docker run` client — separately kill the
    # container itself (see the --name comment in _run_dge_background) so the R/
    # DESeq2 process actually stops running server-side instead of continuing
    # detached until it finishes on its own.
    subprocess.run(["docker", "kill", f"dge-{task_id}"], capture_output=True)
    return JSONResponse({"status": "cancelled"})


@router.get("/dge-cache")
async def list_dge_cache(session_id: str, current_user: User = Depends(get_current_user)):
    rds_path = _sessions.get(session_id)
    if not rds_path:
        raise HTTPException(404, "Session not found")
    _require_session_owner(session_id, current_user)
    return JSONResponse(_list_dge_cache(rds_path))


@router.get("/dge-cache/{cache_key}")
async def get_dge_cache_entry(cache_key: str, session_id: str, current_user: User = Depends(get_current_user)):
    rds_path = _sessions.get(session_id)
    if not rds_path:
        raise HTTPException(404, "Session not found")
    _require_session_owner(session_id, current_user)
    entry = _read_dge_cache_entry(rds_path, cache_key)
    if not entry:
        raise HTTPException(404, "Cache entry not found")
    return JSONResponse(entry)


@router.delete("/dge-cache/{cache_key}")
async def delete_dge_cache_entry(cache_key: str, session_id: str, current_user: User = Depends(get_current_user)):
    rds_path = _sessions.get(session_id)
    if not rds_path:
        raise HTTPException(404, "Session not found")
    _require_session_owner(session_id, current_user)
    if not _delete_dge_cache_entry(rds_path, cache_key):
        raise HTTPException(404, "Cache entry not found")
    return JSONResponse({"status": "deleted"})


# ── Sub-clustering ────────────────────────────────────────────────────────────
class SubclusterRequest(BaseModel):
    session_id:         str
    group_by:           str
    clusters:           str    # comma-separated values of group_by to keep
    use_sctransform:    bool = False
    vars_to_regress:    str = "percent.mt"
    num_pca:            int = 30
    num_pcs_umap:       int = 30
    num_pcs_cluster:    int = 30
    cluster_resolution: float = 0.5
    rm_tcr:             bool = True
    rm_bcr:             bool = True
    integration:        str = "none"   # "none" | "cca" | "rpca" | "harmony" | "all"
    batch_col:          str = "name"   # sample column to integrate over


def _write_subcluster_result(req: "SubclusterRequest", rds_path: str, cache_key: str,
                             out_rds_path: str, result: dict) -> None:
    entry = {
        "cache_key":          cache_key,
        "created_at":         datetime.now(timezone.utc).isoformat(),
        "source_label":       _session_labels.get(req.session_id, os.path.basename(rds_path)),
        "group_by":           req.group_by,
        "clusters":           [c.strip() for c in req.clusters.split(",") if c.strip()],
        "use_sctransform":    req.use_sctransform,
        "vars_to_regress":    req.vars_to_regress,
        "num_pca":            req.num_pca,
        "num_pcs_umap":       req.num_pcs_umap,
        "num_pcs_cluster":    req.num_pcs_cluster,
        "cluster_resolution": req.cluster_resolution,
        "rm_tcr":             req.rm_tcr,
        "rm_bcr":             req.rm_bcr,
        "integration":        result.get("integration", req.integration),
        "batch_col":          result.get("batch_col"),
        "species":            result.get("species", "unknown"),
        "n_cells_before":     result.get("n_cells_before"),
        "n_cells_after":      result.get("n_cells_after"),
        "rds_path":           out_rds_path,
        "result":             result,
    }
    _write_subcluster_cache_entry(rds_path, cache_key, entry)


def _run_subcluster_background(task_id: str, req: "SubclusterRequest", rds_path: str,
                                cache_key: str, out_rds_path: str) -> None:
    # Named for the same reason as the DGE container: proc.kill() alone only stops
    # the local `docker run` CLI client, not the detached --rm container, so cancel
    # has to `docker kill` this name directly too.
    container_name = f"subcluster-{task_id}"
    container_script = os.path.join(R_SCRIPTS, "run_subcluster.R")
    cmd = [
        "docker", "run", "--rm", "--name", container_name,
        "-v", f"{HOST_EXPLORE}:{EXPLORE_DIR}",
        "-v", f"{HOST_SCRIPTS}:{R_SCRIPTS}",
        DOCKER_IMAGE,
        "Rscript", "--vanilla", container_script,
        rds_path, req.group_by, req.clusters,
        "true" if req.use_sctransform else "false", req.vars_to_regress,
        str(req.num_pca), str(req.num_pcs_umap), str(req.num_pcs_cluster),
        str(req.cluster_resolution),
        "true" if req.rm_tcr else "false", "true" if req.rm_bcr else "false",
        out_rds_path, req.integration, req.batch_col,
    ]
    proc = None
    try:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        _subcluster_tasks[task_id]["proc"] = proc
        stdout_chunks = []
        for line in proc.stdout:
            if _subcluster_tasks[task_id].get("status") == "cancelled":
                proc.kill()
                return
            stdout_chunks.append(line)
            _subcluster_tasks[task_id]["log"] = "".join(stdout_chunks)
        proc.wait(timeout=1800)

        if _subcluster_tasks[task_id].get("status") == "cancelled":
            return
        full_output = "".join(stdout_chunks)
        # Scan from the end and only match "{" (never "["): FindClusters(verbose = TRUE)
        # prints Seurat/igraph's Louvain progress bar, one line of which is literally
        # "[----|----|...|" — starting from the front and accepting "[" would grab that
        # stray line instead of the real result, which is always a JSON object emitted
        # as the script's last line. Same approach as the Pathway/CellChat handlers below.
        json_line = next((l for l in reversed(full_output.splitlines()) if l.strip().startswith("{")), None)
        if proc.returncode != 0 or not json_line:
            _subcluster_tasks[task_id].update({"status": "error", "error": full_output[-3000:]})
            return
        result = _parse_json_line(json_line)
        _write_subcluster_result(req, rds_path, cache_key, out_rds_path, result)
        _subcluster_tasks[task_id].update({"status": "done", "result": result, "cache_key": cache_key})
    except subprocess.TimeoutExpired:
        if proc:
            proc.kill()
        _subcluster_tasks[task_id].update({"status": "error", "error": "Sub-clustering run timed out (30 min)"})
    except Exception as exc:
        _subcluster_tasks[task_id].update({"status": "error", "error": str(exc)})
    finally:
        _subcluster_tasks[task_id].pop("proc", None)


@router.post("/subcluster/start")
async def start_subcluster(req: SubclusterRequest, current_user: User = Depends(get_current_user)):
    rds_path = _sessions.get(req.session_id)
    if not rds_path or not os.path.exists(rds_path):
        raise HTTPException(404, "Session not found — please re-upload your file")
    _require_session_owner(req.session_id, current_user)

    clusters_list = [c.strip() for c in req.clusters.split(",") if c.strip()]
    if not clusters_list:
        raise HTTPException(400, "Select at least one cluster to sub-cluster")
    if req.integration not in ("none", "cca", "rpca", "harmony", "all"):
        raise HTTPException(400, "integration must be one of none, cca, rpca, harmony, all")

    cache_key = _subcluster_cache_key(
        req.group_by, clusters_list, req.use_sctransform, req.vars_to_regress,
        req.num_pca, req.num_pcs_umap, req.num_pcs_cluster, req.cluster_resolution,
        req.rm_tcr, req.rm_bcr, req.integration, req.batch_col,
    )

    cached_entry = _read_subcluster_cache_entry(rds_path, cache_key)
    if cached_entry and os.path.exists(cached_entry.get("rds_path", "")):
        return JSONResponse({**cached_entry["result"], "cache_key": cache_key, "cached": True})

    task_id      = str(uuid.uuid4())
    cache_dir    = _subcluster_cache_dir_for(rds_path)
    out_rds_path = os.path.join(cache_dir, f"{cache_key}.rds")
    _subcluster_tasks[task_id] = {"status": "running", "owner": current_user.id}
    thread = threading.Thread(
        target=_run_subcluster_background,
        args=(task_id, req, rds_path, cache_key, out_rds_path),
        daemon=True,
    )
    thread.start()
    return JSONResponse({"cached": False, "task_id": task_id})


@router.get("/subcluster/{task_id}")
async def get_subcluster_status(task_id: str, current_user: User = Depends(get_current_user)):
    task = _subcluster_tasks.get(task_id)
    if task is None:
        raise HTTPException(404, "Task not found")
    _require_task_owner(task, current_user)
    response = {"status": task.get("status"), "log": task.get("log", "")}
    if task.get("status") == "done":
        response.update(task.get("result", {}))
        response["cache_key"] = task.get("cache_key")
    if task.get("status") == "error":
        response["error"] = task.get("error")
    return JSONResponse(response)


@router.post("/subcluster/{task_id}/cancel")
async def cancel_subcluster(task_id: str, current_user: User = Depends(get_current_user)):
    task = _subcluster_tasks.get(task_id)
    if task is None:
        raise HTTPException(404, "Task not found")
    _require_task_owner(task, current_user)
    if task.get("status") != "running":
        raise HTTPException(400, "Task is not running")
    task.update({"status": "cancelled"})
    proc = task.get("proc")
    if proc:
        proc.kill()
    subprocess.run(["docker", "kill", f"subcluster-{task_id}"], capture_output=True)
    return JSONResponse({"status": "cancelled"})


@router.get("/subcluster-cache")
async def list_subcluster_cache(session_id: str, current_user: User = Depends(get_current_user)):
    rds_path = _sessions.get(session_id)
    if not rds_path:
        raise HTTPException(404, "Session not found")
    _require_session_owner(session_id, current_user)
    return JSONResponse(_list_subcluster_cache(rds_path))


@router.get("/subcluster-cache/{cache_key}")
async def get_subcluster_cache_entry(cache_key: str, session_id: str, current_user: User = Depends(get_current_user)):
    rds_path = _sessions.get(session_id)
    if not rds_path:
        raise HTTPException(404, "Session not found")
    _require_session_owner(session_id, current_user)
    entry = _read_subcluster_cache_entry(rds_path, cache_key)
    if not entry:
        raise HTTPException(404, "Cache entry not found")
    return JSONResponse(entry)


@router.delete("/subcluster-cache/{cache_key}")
async def delete_subcluster_cache_entry(cache_key: str, session_id: str, current_user: User = Depends(get_current_user)):
    rds_path = _sessions.get(session_id)
    if not rds_path:
        raise HTTPException(404, "Session not found")
    _require_session_owner(session_id, current_user)
    if not _delete_subcluster_cache_entry(rds_path, cache_key):
        raise HTTPException(404, "Cache entry not found")
    return JSONResponse({"status": "deleted"})


@router.get("/subcluster-cache/{cache_key}/download")
async def download_subcluster_rds(cache_key: str, session_id: str, current_user: User = Depends(get_current_user)):
    rds_path = _sessions.get(session_id)
    if not rds_path:
        raise HTTPException(404, "Session not found")
    _require_session_owner(session_id, current_user)
    entry = _read_subcluster_cache_entry(rds_path, cache_key)
    if not entry or not entry.get("rds_path") or not os.path.exists(entry["rds_path"]):
        raise HTTPException(404, "Sub-clustered file not found")
    return FileResponse(entry["rds_path"], media_type="application/octet-stream",
                        filename=f"subcluster_{cache_key}.rds")


_PRESET_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")


class SubclusterSavePresetRequest(BaseModel):
    session_id: str
    project:    str
    name:       str    # preset file name, with or without the .rds suffix


@router.post("/subcluster-cache/{cache_key}/save-preset")
async def save_subcluster_as_preset(
    cache_key: str,
    req: SubclusterSavePresetRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Copy a sub-clustered Seurat object into Explore's preset library under a
    user-chosen project/name, so it can be loaded later like any other preset."""
    rds_path = _sessions.get(req.session_id)
    if not rds_path:
        raise HTTPException(404, "Session not found")
    _require_session_owner(req.session_id, current_user)
    entry = _read_subcluster_cache_entry(rds_path, cache_key)
    if not entry or not entry.get("rds_path") or not os.path.exists(entry["rds_path"]):
        raise HTTPException(404, "Sub-clustered file not found")

    project = req.project.strip()
    name    = req.name.strip()
    if name.lower().endswith(".rds"):
        name = name[:-4]
    if not _PRESET_NAME_RE.match(project) or not _PRESET_NAME_RE.match(name):
        raise HTTPException(400, "Project and preset names may only contain letters, digits, '.', '_' and '-'")
    # Admins may create new projects; everyone else can only save into projects
    # they've been granted, otherwise the preset would be invisible to them.
    if not await user_has_project_access(db, current_user, project):
        raise HTTPException(403, "You do not have access to this project")

    dest_dir  = os.path.join(PRESETS_DIR, project)
    dest_path = os.path.join(dest_dir, f"{name}.rds")
    if os.path.exists(dest_path):
        raise HTTPException(409, f"A preset named '{name}.rds' already exists in '{project}'")
    os.makedirs(dest_dir, exist_ok=True)
    shutil.copyfile(entry["rds_path"], dest_path)
    return JSONResponse({"project": project, "filename": f"{name}.rds"})


# ── Re-clustering at a new resolution ─────────────────────────────────────────
# Re-runs FindClusters on the object's existing SNN graph and returns the new
# assignments as one extra metadata column. By default that column only lives in
# the browser session; with save_to_original the R script also writes it back
# into the preset .rds itself (temp file + atomic rename), so it shows up for
# everyone who loads the preset and server-side analyses (DGE, sub-clustering)
# can group by it.
_RECLUSTER_COLUMN_RE = re.compile(r"^[A-Za-z][A-Za-z0-9._-]*$")
# One in-flight save per preset file — two concurrent saves would each read the
# original, add their own column, and the second rename would drop the first's.
_recluster_save_locks: dict[str, threading.Lock] = {}


class ReclusterRequest(BaseModel):
    session_id:         str
    cluster_resolution: float = 0.8
    algorithm:          int = 1     # FindClusters: 1 Louvain (Seurat default), 2 Louvain multilevel, 3 SLM
    reduction:          str = ""    # "" = reuse the stored SNN graph; else rebuild it from this reduction
    num_pcs:            int = 30    # dims for a rebuilt graph (same default as the Seurat pipeline)
    column_name:        str
    save_to_original:   bool = False


def _run_recluster_background(task_id: str, req: "ReclusterRequest", rds_path: str,
                              tmp_rds_path: str, save_lock: Optional[threading.Lock]) -> None:
    container_name = f"recluster-{task_id}"
    container_script = os.path.join(R_SCRIPTS, "run_recluster.R")
    cmd = [
        "docker", "run", "--rm", "--name", container_name,
        "-v", f"{HOST_EXPLORE}:{EXPLORE_DIR}",
        "-v", f"{HOST_SCRIPTS}:{R_SCRIPTS}",
        DOCKER_IMAGE,
        "Rscript", "--vanilla", container_script,
        rds_path, str(req.cluster_resolution), str(req.algorithm), req.reduction, str(req.num_pcs),
        req.column_name, "true" if req.save_to_original else "false", tmp_rds_path,
    ]
    proc = None
    try:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        _recluster_tasks[task_id]["proc"] = proc
        stdout_chunks = []
        for line in proc.stdout:
            if _recluster_tasks[task_id].get("status") == "cancelled":
                proc.kill()
                return
            stdout_chunks.append(line)
            _recluster_tasks[task_id]["log"] = "".join(stdout_chunks)
        proc.wait(timeout=1800)

        if _recluster_tasks[task_id].get("status") == "cancelled":
            return
        full_output = "".join(stdout_chunks)
        # Scan from the end, "{" only — see the FindClusters progress-bar note in
        # _run_subcluster_background.
        json_line = next((l for l in reversed(full_output.splitlines()) if l.strip().startswith("{")), None)
        if proc.returncode != 0 or not json_line:
            _recluster_tasks[task_id].update({"status": "error", "error": full_output[-3000:]})
            return
        result = _parse_json_line(json_line)
        _recluster_tasks[task_id].update({"status": "done", "result": result})
    except subprocess.TimeoutExpired:
        if proc:
            proc.kill()
        _recluster_tasks[task_id].update({"status": "error", "error": "Re-clustering run timed out (30 min)"})
    except Exception as exc:
        _recluster_tasks[task_id].update({"status": "error", "error": str(exc)})
    finally:
        _recluster_tasks[task_id].pop("proc", None)
        # A cancelled/failed save can leave a partially written temp file behind;
        # the original preset is untouched since the rename never happened.
        if os.path.exists(tmp_rds_path):
            try:
                os.remove(tmp_rds_path)
            except OSError:
                pass
        if save_lock:
            save_lock.release()


@router.post("/recluster/start")
async def start_recluster(
    req: ReclusterRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    rds_path = _sessions.get(req.session_id)
    if not rds_path or not os.path.exists(rds_path):
        raise HTTPException(404, "Session not found — please re-upload your file")
    _require_session_owner(req.session_id, current_user)

    req.column_name = req.column_name.strip()
    if not _RECLUSTER_COLUMN_RE.match(req.column_name):
        raise HTTPException(400, "Column name must start with a letter and contain only letters, digits, '.', '_' and '-'")
    if req.cluster_resolution <= 0:
        raise HTTPException(400, "Cluster resolution must be greater than 0")
    if req.algorithm not in (1, 2, 3):
        raise HTTPException(400, "algorithm must be 1 (Louvain), 2 (Louvain multilevel) or 3 (SLM)")
    if req.num_pcs < 2:
        raise HTTPException(400, "num_pcs must be at least 2")
    req.reduction = req.reduction.strip()
    if req.reduction and not _PRESET_NAME_RE.match(req.reduction):
        raise HTTPException(400, "Invalid reduction name")

    save_lock = None
    if req.save_to_original:
        project = _session_presets.get(req.session_id)
        if not project:
            raise HTTPException(400, "Only objects loaded from a preset can be saved back to the original")
        if not await user_has_project_access(db, current_user, project):
            raise HTTPException(403, "You do not have access to this project")
        save_lock = _recluster_save_locks.setdefault(rds_path, threading.Lock())
        if not save_lock.acquire(blocking=False):
            raise HTTPException(409, "Another re-clustering run is already saving into this preset — try again when it finishes")

    task_id      = str(uuid.uuid4())
    tmp_rds_path = f"{rds_path}.recluster-{task_id}.tmp"
    _recluster_tasks[task_id] = {"status": "running", "owner": current_user.id}
    thread = threading.Thread(
        target=_run_recluster_background,
        args=(task_id, req, rds_path, tmp_rds_path, save_lock),
        daemon=True,
    )
    thread.start()
    return JSONResponse({"task_id": task_id})


@router.get("/recluster/{task_id}")
async def get_recluster_status(task_id: str, current_user: User = Depends(get_current_user)):
    task = _recluster_tasks.get(task_id)
    if task is None:
        raise HTTPException(404, "Task not found")
    _require_task_owner(task, current_user)
    response = {"status": task.get("status"), "log": task.get("log", "")}
    if task.get("status") == "done":
        response.update(task.get("result", {}))
    if task.get("status") == "error":
        response["error"] = task.get("error")
    return JSONResponse(response)


@router.post("/recluster/{task_id}/cancel")
async def cancel_recluster(task_id: str, current_user: User = Depends(get_current_user)):
    task = _recluster_tasks.get(task_id)
    if task is None:
        raise HTTPException(404, "Task not found")
    _require_task_owner(task, current_user)
    if task.get("status") != "running":
        raise HTTPException(400, "Task is not running")
    task.update({"status": "cancelled"})
    proc = task.get("proc")
    if proc:
        proc.kill()
    subprocess.run(["docker", "kill", f"recluster-{task_id}"], capture_output=True)
    return JSONResponse({"status": "cancelled"})


# ── Pathway Analysis ─────────────────────────────────────────────────────────
class PathwayRequest(BaseModel):
    session_id:  str
    csv_data:    str        # JSON-encoded list of row dicts (the DGE markers table)
    species:     str = "auto"
    pval_cutoff: float = 0.05
    # Which analyses to run — empty lists mean "all" (the original run-everything behaviour)
    methods:     list[str] = []   # subset of PATHWAY_METHODS
    databases:   list[str] = []   # subset of PATHWAY_DATABASES
    msigdb_collections: list[str] = []   # e.g. ["H", "C2"]; empty = all for the species
    # Display-only description of where the gene list came from (e.g. which DGE
    # comparison) — stored with the cached result, not part of the cache key.
    gene_source: str = ""


PATHWAY_METHODS   = {"ORA", "GSEA"}
PATHWAY_DATABASES = {"GO", "KEGG", "WP", "MSIGDB"}
MSIGDB_COLLECTIONS = {"H", "C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8",
                      "M1", "M2", "M3", "M4", "M5", "M6", "M7", "M8"}


def _write_pathway_result(req: "PathwayRequest", rds_path: str, cache_key: str, n_genes: int,
                          methods: list[str], databases: list[str], msigdb_collections: list[str],
                          result: dict) -> None:
    entry = {
        "cache_key":          cache_key,
        "created_at":         datetime.now(timezone.utc).isoformat(),
        "source_label":       _session_labels.get(req.session_id, os.path.basename(rds_path)),
        "gene_source":        req.gene_source or None,
        "species":            req.species,
        "pval_cutoff":        req.pval_cutoff,
        "methods":            methods,
        "databases":          databases,
        "msigdb_collections": msigdb_collections,
        "n_genes":            n_genes,
        "n_tables":           sum(1 for v in result.values() if v),
        "result":             result,
    }
    _write_pathway_cache_entry(rds_path, cache_key, entry)


def _run_pathway_background(task_id: str, csv_path: str, outdir: str, pval: float, species: str,
                            methods: str, databases: str, msigdb_collections: str,
                            on_done=None):
    container_script = os.path.join(R_SCRIPTS, "run_pathway_analysis.R")
    log_path = os.path.join(outdir, "run.log")
    cmd = [
        "docker", "run", "--rm",
        "-v", f"{HOST_EXPLORE}:{EXPLORE_DIR}",
        "-v", f"{HOST_SCRIPTS}:{R_SCRIPTS}",
        DOCKER_IMAGE,
        "Rscript", "--vanilla", container_script,
        csv_path, outdir, str(pval), species, methods, databases, msigdb_collections,
    ]
    try:
        with open(log_path, "w") as log_f:
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
            _pathway_tasks[task_id]["proc"] = proc
            stdout_chunks = []
            for line in proc.stdout:
                if _pathway_tasks[task_id].get("status") == "cancelled":
                    proc.kill()
                    return
                log_f.write(line)
                log_f.flush()
                stdout_chunks.append(line)
                _pathway_tasks[task_id]["log"] = "".join(stdout_chunks)
            proc.wait(timeout=1800)

        if _pathway_tasks[task_id].get("status") == "cancelled":
            return
        full_output = "".join(stdout_chunks)
        json_line = next((l for l in reversed(full_output.splitlines()) if l.strip().startswith("{")), None)

        if proc.returncode != 0 or not json_line:
            _pathway_tasks[task_id].update({"status": "error", "error": full_output[-4000:]})
            return
        parsed = _parse_json_line(json_line)
        if on_done:
            on_done(parsed)
        _pathway_tasks[task_id].update({"status": "done", "results": parsed})
    except subprocess.TimeoutExpired:
        proc.kill()
        _pathway_tasks[task_id].update({"status": "error", "error": "Pathway analysis timed out (30 min)"})
    except Exception as exc:
        _pathway_tasks[task_id].update({"status": "error", "error": str(exc)})
    finally:
        _pathway_tasks[task_id].pop("proc", None)


@router.post("/pathway")
async def start_pathway_analysis(req: PathwayRequest, current_user: User = Depends(get_current_user)):
    rds_path = _sessions.get(req.session_id)
    if not rds_path:
        raise HTTPException(404, "Session not found")
    _require_session_owner(req.session_id, current_user)
    if req.species not in ("hsa", "mmu", "auto"):
        raise HTTPException(400, "species must be 'hsa', 'mmu', or 'auto'")
    methods   = [m.upper() for m in req.methods]
    databases = [d.upper() for d in req.databases]
    msigdb_collections = [c.upper() for c in req.msigdb_collections]
    if not set(methods) <= PATHWAY_METHODS:
        raise HTTPException(400, f"methods must be a subset of {sorted(PATHWAY_METHODS)}")
    if not set(databases) <= PATHWAY_DATABASES:
        raise HTTPException(400, f"databases must be a subset of {sorted(PATHWAY_DATABASES)}")
    if not set(msigdb_collections) <= MSIGDB_COLLECTIONS:
        raise HTTPException(400, f"msigdb_collections must be a subset of {sorted(MSIGDB_COLLECTIONS)}")

    rows = json.loads(req.csv_data)
    if not rows:
        raise HTTPException(400, "Gene list is empty")

    cache_key = _pathway_cache_key(rows, req.species, req.pval_cutoff, methods, databases, msigdb_collections)
    cached_entry = _read_pathway_cache_entry(rds_path, cache_key)
    if cached_entry:
        return JSONResponse({"cached": True, "cache_key": cache_key,
                             "created_at": cached_entry.get("created_at"),
                             "results": cached_entry["result"]})

    task_id = str(uuid.uuid4())
    task_dir = os.path.join(EXPLORE_DIR, f"pathway_{task_id}")
    os.makedirs(task_dir, exist_ok=True)

    # Write the DGE CSV passed from the frontend
    csv_path = os.path.join(task_dir, "input_genes.csv")
    import csv as _csv
    with open(csv_path, "w", newline="") as f:
        writer = _csv.DictWriter(f, fieldnames=rows[0].keys())
        writer.writeheader()
        writer.writerows(rows)

    def on_done(result: dict) -> None:
        _write_pathway_result(req, rds_path, cache_key, len(rows), methods, databases,
                              msigdb_collections, result)

    _pathway_tasks[task_id] = {"status": "running", "owner": current_user.id, "cache_key": cache_key}
    thread = threading.Thread(
        target=_run_pathway_background,
        args=(task_id, csv_path, task_dir, req.pval_cutoff, req.species,
              ",".join(methods), ",".join(databases), ",".join(msigdb_collections), on_done),
        daemon=True,
    )
    thread.start()
    return JSONResponse({"cached": False, "task_id": task_id})


@router.get("/pathway/{task_id}")
async def get_pathway_result(task_id: str, current_user: User = Depends(get_current_user)):
    task = _pathway_tasks.get(task_id)
    if task is None:
        raise HTTPException(404, "Task not found")
    _require_task_owner(task, current_user)
    response = {"status": task.get("status"), "log": task.get("log", "")}
    if task.get("status") == "done":
        response["results"] = task.get("results")
        response["cache_key"] = task.get("cache_key")
    if task.get("status") == "error":
        response["error"] = task.get("error")
    return JSONResponse(response)


@router.post("/pathway/{task_id}/cancel")
async def cancel_pathway(task_id: str, current_user: User = Depends(get_current_user)):
    task = _pathway_tasks.get(task_id)
    if task is None:
        raise HTTPException(404, "Task not found")
    _require_task_owner(task, current_user)
    if task.get("status") != "running":
        raise HTTPException(400, "Task is not running")
    proc = task.get("proc")
    if proc:
        proc.kill()
    task.update({"status": "cancelled"})
    return JSONResponse({"status": "cancelled"})


@router.get("/pathway-cache")
async def list_pathway_cache(session_id: str, current_user: User = Depends(get_current_user)):
    rds_path = _sessions.get(session_id)
    if not rds_path:
        raise HTTPException(404, "Session not found")
    _require_session_owner(session_id, current_user)
    return JSONResponse(_list_pathway_cache(rds_path))


@router.get("/pathway-cache/{cache_key}")
async def get_pathway_cache_entry(cache_key: str, session_id: str, current_user: User = Depends(get_current_user)):
    rds_path = _sessions.get(session_id)
    if not rds_path:
        raise HTTPException(404, "Session not found")
    _require_session_owner(session_id, current_user)
    entry = _read_pathway_cache_entry(rds_path, cache_key)
    if not entry:
        raise HTTPException(404, "Cache entry not found")
    return JSONResponse(entry)


@router.delete("/pathway-cache/{cache_key}")
async def delete_pathway_cache_entry(cache_key: str, session_id: str, current_user: User = Depends(get_current_user)):
    rds_path = _sessions.get(session_id)
    if not rds_path:
        raise HTTPException(404, "Session not found")
    _require_session_owner(session_id, current_user)
    if not _delete_pathway_cache_entry(rds_path, cache_key):
        raise HTTPException(404, "Cache entry not found")
    return JSONResponse({"status": "deleted"})


# ── Gene Module Score ─────────────────────────────────────────────────────────
# AddModuleScore runs inside the pipeline image (same as DGE/pathway), so this
# follows the same upload-then-poll-a-background-task shape as pathway analysis,
# but the R side only returns {cells, expression} — one array of per-cell scores
# per module, exactly like get_expression.R's per-gene output — so the frontend
# can reuse the existing per-cell UMAP/violin plotting code, and derive the
# per-cluster z-scored heatmap client-side from whichever metadata column is
# currently selected as "colour by".
def _run_module_score_background(task_id: str, rds_path: str, gene_list_path: str,
                                 assay: str, ctrl: int):
    container_script = os.path.join(R_SCRIPTS, "module_score.R")
    cmd = [
        "docker", "run", "--rm",
        "-v", f"{HOST_EXPLORE}:{EXPLORE_DIR}",
        "-v", f"{HOST_SCRIPTS}:{R_SCRIPTS}",
        DOCKER_IMAGE,
        "Rscript", "--vanilla", container_script,
        rds_path, gene_list_path, assay, str(ctrl),
    ]
    proc = None
    try:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        _module_score_tasks[task_id]["proc"] = proc
        stdout_chunks = []
        for line in proc.stdout:
            if _module_score_tasks[task_id].get("status") == "cancelled":
                proc.kill()
                return
            stdout_chunks.append(line)
            _module_score_tasks[task_id]["log"] = "".join(stdout_chunks)
        proc.wait(timeout=600)

        if _module_score_tasks[task_id].get("status") == "cancelled":
            return
        full_output = "".join(stdout_chunks)
        json_line = next((l for l in full_output.splitlines() if l.strip().startswith("{")), None)
        if proc.returncode != 0 or not json_line:
            _module_score_tasks[task_id].update({"status": "error", "error": full_output[-3000:]})
            return
        result = _parse_json_line(json_line)
        if not result.get("expression"):
            _module_score_tasks[task_id].update({
                "status": "error",
                "error": "None of the uploaded gene modules matched genes in this dataset.",
            })
            return
        _module_score_tasks[task_id].update({"status": "done", "result": result})
    except subprocess.TimeoutExpired:
        if proc:
            proc.kill()
        _module_score_tasks[task_id].update({"status": "error", "error": "Module score run timed out (10 min)"})
    except Exception as exc:
        _module_score_tasks[task_id].update({"status": "error", "error": str(exc)})
    finally:
        _module_score_tasks[task_id].pop("proc", None)


@router.post("/module-score/start")
async def start_module_score(
    session_id: str = Form(...),
    assay:      str = Form("SCT"),
    ctrl:       int = Form(50),
    file:       UploadFile = File(...),
    current_user: User = Depends(get_current_user),
):
    rds_path = _sessions.get(session_id)
    if not rds_path or not os.path.exists(rds_path):
        raise HTTPException(404, "Session not found — please re-upload your file")
    _require_session_owner(session_id, current_user)

    ext = os.path.splitext(file.filename or "")[1].lower().lstrip(".")
    if ext not in ("csv", "xls", "xlsx"):
        raise HTTPException(400, "Gene list must be a .csv, .xls, or .xlsx file")

    task_id  = str(uuid.uuid4())
    task_dir = os.path.join(EXPLORE_DIR, f"module_score_{task_id}")
    os.makedirs(task_dir, exist_ok=True)
    gene_list_path = os.path.join(task_dir, f"gene_list.{ext}")
    content = await file.read()
    with open(gene_list_path, "wb") as f:
        f.write(content)

    _module_score_tasks[task_id] = {"status": "running", "owner": current_user.id}
    thread = threading.Thread(
        target=_run_module_score_background,
        args=(task_id, rds_path, gene_list_path, assay, ctrl),
        daemon=True,
    )
    thread.start()
    return JSONResponse({"task_id": task_id})


@router.get("/module-score/{task_id}")
async def get_module_score_status(task_id: str, current_user: User = Depends(get_current_user)):
    task = _module_score_tasks.get(task_id)
    if task is None:
        raise HTTPException(404, "Task not found")
    _require_task_owner(task, current_user)
    response = {"status": task.get("status"), "log": task.get("log", "")}
    if task.get("status") == "done":
        response.update(task.get("result", {}))
    if task.get("status") == "error":
        response["error"] = task.get("error")
    return JSONResponse(response)


@router.post("/module-score/{task_id}/cancel")
async def cancel_module_score(task_id: str, current_user: User = Depends(get_current_user)):
    task = _module_score_tasks.get(task_id)
    if task is None:
        raise HTTPException(404, "Task not found")
    _require_task_owner(task, current_user)
    if task.get("status") != "running":
        raise HTTPException(400, "Task is not running")
    proc = task.get("proc")
    if proc:
        proc.kill()
    task.update({"status": "cancelled"})
    return JSONResponse({"status": "cancelled"})


# ── CellChat Analysis ─────────────────────────────────────────────────────────
_cellchat_tasks: dict[str, dict] = {}

# Lives next to the other R scripts, so it's already mounted into the R container.
CELLCHAT_RMD = os.path.join(R_SCRIPTS, "CellChat_single_analysis.Rmd")

# Serve rendered HTML files from the explore dir
@router.get("/cellchat/html/{task_id}")
async def get_cellchat_html(task_id: str, current_user: User = Depends(get_current_user)):
    task = _cellchat_tasks.get(task_id)
    if not task or task.get("status") != "done":
        raise HTTPException(404, "Report not ready")
    _require_task_owner(task, current_user)
    html_path = task.get("html", "").replace(HOST_EXPLORE, EXPLORE_DIR)
    if not os.path.exists(html_path):
        raise HTTPException(404, "HTML file not found")
    return FileResponse(html_path, media_type="text/html")


class CellChatRequest(BaseModel):
    session_id:     str
    sample_id:      str = "ALL"
    filter10cells:  str = "NoFilter"   # "Filter10" or "NoFilter"
    reduction_name: str = "umap"
    cluster_name:   str = "seurat_clusters"
    input_spec:     str = "Human"      # "Human" or "Mouse"


def _run_cellchat_background(task_id: str, rds_path: str, outdir: str, req: dict):
    container_script = os.path.join(R_SCRIPTS, "run_cellchat.R")
    log_path = os.path.join(outdir, "run.log")

    cmd = [
        "docker", "run", "--rm",
        "-v", f"{HOST_EXPLORE}:{EXPLORE_DIR}",
        "-v", f"{HOST_SCRIPTS}:{R_SCRIPTS}",
        DOCKER_IMAGE,
        "Rscript", "--vanilla", container_script,
        rds_path, outdir,
        req["sample_id"], req["filter10cells"],
        req["reduction_name"], req["cluster_name"],
        req["input_spec"], CELLCHAT_RMD,
    ]
    try:
        with open(log_path, "w") as log_f:
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
            _cellchat_tasks[task_id]["proc"] = proc
            chunks = []
            for line in proc.stdout:
                if _cellchat_tasks[task_id].get("status") == "cancelled":
                    proc.kill()
                    return
                log_f.write(line)
                log_f.flush()
                chunks.append(line)
                _cellchat_tasks[task_id]["log"] = "".join(chunks)
            proc.wait(timeout=3600)

        if _cellchat_tasks[task_id].get("status") == "cancelled":
            return
        full_output = "".join(chunks)
        json_line = next((l for l in reversed(full_output.splitlines()) if l.strip().startswith("{")), None)

        if proc.returncode != 0 or not json_line:
            _cellchat_tasks[task_id].update({"status": "error", "error": full_output[-4000:]})
            return
        parsed = _parse_json_line(json_line)
        _cellchat_tasks[task_id].update({"status": "done", "html": parsed.get("html", "")})
    except subprocess.TimeoutExpired:
        proc.kill()
        _cellchat_tasks[task_id].update({"status": "error", "error": "CellChat timed out (60 min)"})
    except Exception as exc:
        _cellchat_tasks[task_id].update({"status": "error", "error": str(exc)})
    finally:
        _cellchat_tasks[task_id].pop("proc", None)


@router.post("/cellchat")
async def start_cellchat(req: CellChatRequest, current_user: User = Depends(get_current_user)):
    rds_path = _sessions.get(req.session_id)
    if not rds_path or not os.path.exists(rds_path):
        raise HTTPException(404, "Session not found — please re-upload your file")
    _require_session_owner(req.session_id, current_user)

    task_id  = str(uuid.uuid4())
    task_dir = os.path.join(EXPLORE_DIR, f"cellchat_{task_id}")
    os.makedirs(task_dir, exist_ok=True)

    _cellchat_tasks[task_id] = {"status": "running", "owner": current_user.id}
    thread = threading.Thread(
        target=_run_cellchat_background,
        args=(task_id, rds_path, task_dir, req.model_dump()),
        daemon=True,
    )
    thread.start()
    return JSONResponse({"task_id": task_id})


@router.get("/cellchat/{task_id}")
async def get_cellchat_status(task_id: str, current_user: User = Depends(get_current_user)):
    task = _cellchat_tasks.get(task_id)
    if task is None:
        raise HTTPException(404, "Task not found")
    _require_task_owner(task, current_user)
    result = {"status": task.get("status"), "log": task.get("log", "")}
    if task.get("status") == "done":
        result["report_url"] = f"/explore/cellchat/html/{task_id}"
    if task.get("status") == "error":
        result["error"] = task.get("error")
    return JSONResponse(result)


@router.post("/cellchat/{task_id}/cancel")
async def cancel_cellchat(task_id: str, current_user: User = Depends(get_current_user)):
    task = _cellchat_tasks.get(task_id)
    if task is None:
        raise HTTPException(404, "Task not found")
    _require_task_owner(task, current_user)
    if task.get("status") != "running":
        raise HTTPException(400, "Task is not running")
    proc = task.get("proc")
    if proc:
        proc.kill()
    task.update({"status": "cancelled"})
    return JSONResponse({"status": "cancelled"})
