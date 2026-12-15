const $ = selector => document.querySelector(selector);
const state = { albums: [], files: [], albumId: null, editingId: null, coverIndex: 0, reviewToken: null };

async function api(url, options) {
  const response = await fetch(url, options);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "操作失败");
  return result;
}

function slugify(value) {
  return value.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char]);
}

function renderAlbumTree(albums) {
  const groups = new Map();
  for (const album of albums) {
    const group = groups.get(album.province.adcode) || { province: album.province, albums: [] };
    group.albums.push(album);
    groups.set(album.province.adcode, group);
  }
  return [...groups.values()].sort((a, b) => a.province.adcode - b.province.adcode).map(group => `
    <section class="province-group">
      <div class="province-label"><span>${escapeHtml(group.province.name)}</span><small>${group.albums.length}</small></div>
      ${group.albums.map(album => `<button type="button" class="album-item" data-album-id="${album.id}">
        <span>${escapeHtml(album.title)}</span><small>${album.photos.length} 张照片</small>
      </button>`).join("")}
    </section>`).join("");
}

async function loadState() {
  const data = await api("/api/state");
  state.albums = data.albums;
  $("#province").innerHTML = data.provinces.map(item => `<option value="${item.adcode}">${escapeHtml(item.name)}</option>`).join("");
  $("#album-count").textContent = data.albums.length;
  $("#album-list").innerHTML = renderAlbumTree(data.albums) || '<p class="muted">还没有相册</p>';
  $("#upload").title = data.ossConfigured ? "" : "需要先配置 OSS 环境变量";
}

function reset() {
  state.files.filter(item => item.file).forEach(item => URL.revokeObjectURL(item.url));
  Object.assign(state, { files: [], albumId: null, editingId: null, coverIndex: 0, reviewToken: null });
  $("#album-form").reset();
  $("#slug").dataset.edited = "";
  $("#province").disabled = false;
  $("#slug").disabled = false;
  $("#takenAt").value = new Date().toISOString().slice(0, 10);
  $("#photo-grid").innerHTML = "";
  $("#drop-zone").hidden = false;
  $("#release").hidden = true;
  $("#save-status").textContent = "";
  document.querySelector("main header h2").textContent = "创建旅行相册";
}

function editAlbum(album) {
  reset();
  state.albumId = album.id;
  state.editingId = album.id;
  state.files = album.photos.map((photo, index) => ({
    file: null,
    url: `/api/albums/${album.id}/photos/${index}/thumbnail`,
    sourceUrl: `/api/albums/${album.id}/photos/${index}/src`,
    existingSrc: photo.src,
    existingThumbnail: photo.thumbnail,
    width: photo.width,
    height: photo.height,
    alt: photo.alt || "",
    caption: photo.caption || "",
    takenAt: photo.takenAt,
    location: photo.location,
    x: 50,
    y: 50,
    zoom: 100,
    cropDirty: false,
  }));
  state.coverIndex = Math.max(0, album.photos.findIndex(photo => photo.thumbnail === album.cover || photo.src === album.cover));
  $("#province").value = album.province.adcode;
  $("#title").value = album.title;
  $("#slug").value = album.slug;
  $("#takenAt").value = String(album.takenAt || album.publishedAt || "").slice(0, 10);
  $("#description").value = album.description || "";
  $("#province").disabled = true;
  $("#slug").disabled = true;
  document.querySelector("main header h2").textContent = `编辑：${album.title}`;
  $("#save-status").textContent = "可新增、删除照片，重新裁切缩略图或更换封面。";
  renderPhotos();
}

function addFiles(files) {
  for (const file of files) {
    if (!file.type.startsWith("image/")) continue;
    state.files.push({ file, url: URL.createObjectURL(file), alt: "", caption: "", x: 50, y: 50, zoom: 100, cropDirty: true });
  }
  renderPhotos();
}

function renderPhotos() {
  $("#drop-zone").hidden = state.files.length > 0;
  $("#photo-grid").innerHTML = state.files.map((item, index) => `
    <article class="photo-card" data-index="${index}">
      <div class="crop-preview">
        <img src="${item.url}" alt="">
        <button type="button" class="cover-badge" data-cover="${index}">${index === state.coverIndex ? "✓ 当前封面" : "设为封面"}</button>
        <button type="button" class="remove-photo" data-remove="${index}" aria-label="删除这张照片">×</button>
      </div>
      <div class="photo-fields">
        <label>替代文字<input data-field="alt" value="${escapeHtml(item.alt || "")}" placeholder="描述照片内容"></label>
        <label>照片说明<input data-field="caption" value="${escapeHtml(item.caption || "")}" placeholder="可选"></label>
        <div class="crop-controls">
          <label>横向<input type="range" data-crop="x" min="0" max="100" value="${item.x}"></label>
          <label>纵向<input type="range" data-crop="y" min="0" max="100" value="${item.y}"></label>
          <label>缩放<input type="range" data-crop="zoom" min="100" max="220" value="${item.zoom}"></label>
        </div>
      </div>
    </article>`).join("");
}

function updatePreview(card, item) {
  const image = card.querySelector("img");
  image.style.objectPosition = `${item.x}% ${item.y}%`;
  image.style.transform = `scale(${item.zoom / 100})`;
}

async function sourceBlob(item) {
  if (item.file) return item.file;
  const response = await fetch(item.sourceUrl);
  if (!response.ok) throw new Error("无法读取已有原图");
  return response.blob();
}

async function croppedBlob(item) {
  const image = await createImageBitmap(await sourceBlob(item));
  const canvas = document.createElement("canvas");
  canvas.width = 800;
  canvas.height = 500;
  const scale = Math.max(canvas.width / image.width, canvas.height / image.height) * (item.zoom / 100);
  const drawWidth = image.width * scale;
  const drawHeight = image.height * scale;
  const maxX = Math.max(0, drawWidth - canvas.width);
  const maxY = Math.max(0, drawHeight - canvas.height);
  canvas.getContext("2d").drawImage(image, -(item.x / 100) * maxX, -(item.y / 100) * maxY, drawWidth, drawHeight);
  image.close();
  return new Promise(resolve => canvas.toBlob(resolve, "image/webp", 0.86));
}

$("#title").addEventListener("input", event => {
  if (!state.editingId && !$("#slug").dataset.edited) {
    $("#slug").value = slugify(event.target.value);
  }
});
$("#slug").addEventListener("input", () => { $("#slug").dataset.edited = "true"; });
$("#new-album").addEventListener("click", reset);
$("#album-list").addEventListener("click", event => {
  const button = event.target.closest("[data-album-id]");
  if (button) editAlbum(state.albums.find(album => album.id === button.dataset.albumId));
});
$("#photos").addEventListener("change", event => addFiles(event.target.files));
$("#drop-zone").addEventListener("click", () => $("#photos").click());
for (const eventName of ["dragenter", "dragover"]) $("#drop-zone").addEventListener(eventName, event => { event.preventDefault(); $("#drop-zone").classList.add("dragging"); });
for (const eventName of ["dragleave", "drop"]) $("#drop-zone").addEventListener(eventName, event => { event.preventDefault(); $("#drop-zone").classList.remove("dragging"); });
$("#drop-zone").addEventListener("drop", event => addFiles(event.dataTransfer.files));

$("#photo-grid").addEventListener("input", event => {
  const card = event.target.closest(".photo-card");
  const item = state.files[Number(card.dataset.index)];
  if (event.target.dataset.field) item[event.target.dataset.field] = event.target.value;
  if (event.target.dataset.crop) {
    item[event.target.dataset.crop] = Number(event.target.value);
    item.cropDirty = true;
    updatePreview(card, item);
  }
});
$("#photo-grid").addEventListener("click", event => {
  const coverButton = event.target.closest("[data-cover]");
  if (coverButton) {
    state.coverIndex = Number(coverButton.dataset.cover);
    renderPhotos();
    return;
  }
  const removeButton = event.target.closest("[data-remove]");
  if (!removeButton || !confirm("从这个相册中移除这张照片？")) return;
  const index = Number(removeButton.dataset.remove);
  const [removed] = state.files.splice(index, 1);
  if (removed.file) URL.revokeObjectURL(removed.url);
  if (state.coverIndex === index) state.coverIndex = 0;
  else if (state.coverIndex > index) state.coverIndex -= 1;
  renderPhotos();
});

$("#album-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (!state.files.length) return alert("请至少保留一张照片");
  const button = event.submitter;
  button.disabled = true;
  $("#save-status").textContent = "正在处理照片并保存…";
  try {
    const form = new FormData();
    const album = {
      existingId: state.editingId,
      provinceAdcode: Number($("#province").value),
      title: $("#title").value,
      slug: $("#slug").value,
      takenAt: $("#takenAt").value,
      description: $("#description").value,
      coverIndex: state.coverIndex,
      photos: state.files.map(item => ({
        existingSrc: item.existingSrc,
        existingThumbnail: item.existingThumbnail,
        width: item.width,
        height: item.height,
        alt: item.alt,
        caption: item.caption,
        takenAt: item.takenAt,
        location: item.location,
      })),
    };
    form.append("album", JSON.stringify(album));
    for (let index = 0; index < state.files.length; index += 1) {
      const item = state.files[index];
      if (item.file) form.append(`photo-${index}`, item.file, item.file.name);
      if (item.cropDirty) form.append(`thumb-${index}`, await croppedBlob(item), `thumb-${index}.webp`);
    }
    const result = await api("/api/albums", { method: "POST", body: form });
    state.albumId = result.id;
    state.editingId = result.id;
    state.reviewToken = null;
    $("#save-status").textContent = result.message;
    $("#release").hidden = false;
    $("#publish").disabled = true;
    $("#release-log").textContent = "本地改动已就绪。请先在公开页面预览，再准备发布。";
    await loadState();
  } catch (error) {
    $("#save-status").textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

async function releaseAction(button, action) {
  if (!state.albumId) throw new Error("请先保存相册");
  button.disabled = true;
  $("#release-log").textContent = "执行中，请稍候…";
  try { return await action(); }
  catch (error) { $("#release-log").textContent = error.message; throw error; }
  finally { button.disabled = false; }
}

$("#upload").addEventListener("click", event => releaseAction(event.currentTarget, async () => {
  const result = await api(`/api/albums/${state.albumId}/upload`, { method: "POST" });
  state.reviewToken = null;
  $("#publish").disabled = true;
  $("#release-log").textContent = result.message;
}));
$("#review").addEventListener("click", event => releaseAction(event.currentTarget, async () => {
  const result = await api(`/api/albums/${state.albumId}/review`, { method: "POST" });
  state.reviewToken = result.token;
  $("#publish").disabled = false;
  $("#release-log").textContent = `构建通过。\n\nAI REVIEW\n${result.reviewOutput}`;
}));
$("#publish").addEventListener("click", async event => {
  if (!confirm("确认将已 review 的改动提交并推送？推送后 GitHub Pages 会自动部署。")) return;
  await releaseAction(event.currentTarget, async () => {
    const message = prompt("提交说明", `feat: update ${state.albumId} photo album`);
    if (!message) throw new Error("已取消推送");
    const result = await api(`/api/albums/${state.albumId}/publish`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: state.reviewToken, message }),
    });
    $("#release-log").textContent = result.message;
    $("#publish").disabled = true;
  });
});

reset();
loadState().catch(error => { $("#save-status").textContent = error.message; });
