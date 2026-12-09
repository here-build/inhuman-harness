import "pdfjs-dist/web/pdf_viewer.css";

import type { ViewerAttachmentPayload, ViewerCleanup } from "../protocol.js";

let cachedWorkerBlobUrl: string | null = null;

async function ensurePdfWorkerConfigured(
  globalWorkerOptions: { workerSrc: string },
  workerAssetUrl: string,
): Promise<void> {
  if (cachedWorkerBlobUrl !== null) {
    globalWorkerOptions.workerSrc = cachedWorkerBlobUrl;
    return;
  }
  try {
    const response = await fetch(workerAssetUrl);
    if (response.ok) {
      const scriptText = await response.text();
      cachedWorkerBlobUrl = URL.createObjectURL(new Blob([scriptText], { type: "text/javascript" }));
      globalWorkerOptions.workerSrc = cachedWorkerBlobUrl;
      return;
    }
  } catch {
    // Fallback to direct asset URL below.
  }
  globalWorkerOptions.workerSrc = workerAssetUrl;
}

export async function renderPdfDocument(
  root: HTMLElement,
  _attachment: ViewerAttachmentPayload,
  bytes: Uint8Array,
): Promise<ViewerCleanup> {
  const [{ getDocument, GlobalWorkerOptions, TextLayer }, { default: workerAssetUrl }] = await Promise.all([
    import("pdfjs-dist"),
    import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
  ]);

  await ensurePdfWorkerConfigured(GlobalWorkerOptions, workerAssetUrl);

  const loadingTask = getDocument({ data: Uint8Array.from(bytes) });
  const pdfDoc = await loadingTask.promise;
  const pageCount = pdfDoc.numPages;

  let disposed = false;
  let scale = 1.25;
  let activeGeneration = 0;
  let observer: IntersectionObserver | null = null;
  const activeTasks = new Set<{ cancel(): void }>();

  const toolbar = document.createElement("div");
  toolbar.className = "v-toolbar";
  const navGroup = document.createElement("div");
  navGroup.className = "v-toolbar-group";
  const prevBtn = document.createElement("button");
  prevBtn.type = "button";
  prevBtn.className = "v-btn";
  prevBtn.textContent = "Prev";
  const pageLabel = document.createElement("span");
  pageLabel.textContent = `1 / ${pageCount}`;
  const nextBtn = document.createElement("button");
  nextBtn.type = "button";
  nextBtn.className = "v-btn";
  nextBtn.textContent = "Next";
  navGroup.append(prevBtn, pageLabel, nextBtn);

  const zoomGroup = document.createElement("div");
  zoomGroup.className = "v-toolbar-group";
  const zoomOutBtn = document.createElement("button");
  zoomOutBtn.type = "button";
  zoomOutBtn.className = "v-btn";
  zoomOutBtn.textContent = "−";
  const zoomResetBtn = document.createElement("button");
  zoomResetBtn.type = "button";
  zoomResetBtn.className = "v-btn";
  const zoomInBtn = document.createElement("button");
  zoomInBtn.type = "button";
  zoomInBtn.className = "v-btn";
  zoomInBtn.textContent = "+";
  const fitBtn = document.createElement("button");
  fitBtn.type = "button";
  fitBtn.className = "v-btn";
  fitBtn.textContent = "Fit";
  zoomGroup.append(zoomOutBtn, zoomResetBtn, zoomInBtn, fitBtn);

  toolbar.append(navGroup, zoomGroup);

  const scroll = document.createElement("div");
  scroll.className = "v-scroll";
  const pagesContainer = document.createElement("div");
  pagesContainer.className = "v-pdf-pages";
  scroll.append(pagesContainer);
  root.append(toolbar, scroll);

  let currentPage = 1;
  const pageBoxes: HTMLDivElement[] = [];

  const updateToolbar = () => {
    pageLabel.textContent = `${currentPage} / ${pageCount}`;
    prevBtn.disabled = currentPage <= 1;
    nextBtn.disabled = currentPage >= pageCount;
    zoomResetBtn.textContent = `${Math.round(scale * 100)}%`;
  };

  const cancelActiveTasks = () => {
    for (const task of activeTasks) {
      try {
        task.cancel();
      } catch {
        // ignore cancellation errors
      }
    }
    activeTasks.clear();
  };

  const renderSinglePage = async (pageNum: number, box: HTMLDivElement, generation: number): Promise<void> => {
    if (disposed || generation !== activeGeneration) return;
    if (box.dataset.renderedGen === String(generation)) return;
    box.dataset.renderedGen = String(generation);

    try {
      const page = await pdfDoc.getPage(pageNum);
      if (disposed || generation !== activeGeneration) return;
      const viewport = page.getViewport({ scale });
      const dpr = Math.min(2, window.devicePixelRatio || 1);

      box.textContent = "";
      box.style.width = `${Math.ceil(viewport.width)}px`;
      box.style.height = `${Math.ceil(viewport.height)}px`;
      box.style.setProperty("--scale-factor", String(viewport.scale));

      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
      canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
      canvas.style.width = `${Math.ceil(viewport.width)}px`;
      canvas.style.height = `${Math.ceil(viewport.height)}px`;
      box.append(canvas);

      const textLayerDiv = document.createElement("div");
      textLayerDiv.className = "textLayer";
      box.append(textLayerDiv);

      const renderTask = page.render({
        canvas,
        viewport,
        ...(dpr !== 1 ? { transform: [dpr, 0, 0, dpr, 0, 0] } : {}),
      });
      activeTasks.add(renderTask);
      await renderTask.promise;
      activeTasks.delete(renderTask);
      if (disposed || generation !== activeGeneration) return;

      const textContent = await page.getTextContent();
      if (disposed || generation !== activeGeneration) return;

      const textLayer = new TextLayer({
        textContentSource: textContent,
        container: textLayerDiv,
        viewport,
      });
      activeTasks.add(textLayer);
      await textLayer.render();
      activeTasks.delete(textLayer);
    } catch {
      // Cancelled re-renders or single page errors shouldn't break scrolling.
    }
  };

  const firstPage = await pdfDoc.getPage(1);
  const baseViewport = firstPage.getViewport({ scale: 1 });

  const rebuildPages = () => {
    activeGeneration += 1;
    const generation = activeGeneration;
    cancelActiveTasks();
    observer?.disconnect();
    pagesContainer.textContent = "";
    pageBoxes.length = 0;

    const estW = Math.ceil(baseViewport.width * scale);
    const estH = Math.ceil(baseViewport.height * scale);

    for (let p = 1; p <= pageCount; p += 1) {
      const box = document.createElement("div");
      box.className = "v-pdf-page";
      box.dataset.page = String(p);
      box.style.width = `${estW}px`;
      box.style.height = `${estH}px`;
      pagesContainer.append(box);
      pageBoxes.push(box);
    }

    if (typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const box = entry.target as HTMLDivElement;
            const p = Number(box.dataset.page ?? "1");
            if (entry.intersectionRatio >= 0.3) {
              currentPage = p;
              updateToolbar();
            }
            void renderSinglePage(p, box, generation);
          }
        },
        { root: scroll, rootMargin: "400px 0px", threshold: [0.01, 0.3] },
      );
      for (const box of pageBoxes) observer.observe(box);
    }
    if (pageBoxes[0]) {
      void renderSinglePage(1, pageBoxes[0], generation);
    }
    updateToolbar();
  };

  const scrollToPage = (pageNum: number) => {
    const clamped = Math.max(1, Math.min(pageCount, pageNum));
    currentPage = clamped;
    updateToolbar();
    const target = pageBoxes[clamped - 1];
    if (target) {
      target.scrollIntoView({ behavior: "smooth", block: "start" });
      void renderSinglePage(clamped, target, activeGeneration);
    }
  };

  prevBtn.addEventListener("click", () => scrollToPage(currentPage - 1));
  nextBtn.addEventListener("click", () => scrollToPage(currentPage + 1));
  zoomOutBtn.addEventListener("click", () => {
    scale = Math.max(0.5, Math.round((scale - 0.2) * 100) / 100);
    rebuildPages();
  });
  zoomInBtn.addEventListener("click", () => {
    scale = Math.min(3, Math.round((scale + 0.2) * 100) / 100);
    rebuildPages();
  });
  zoomResetBtn.addEventListener("click", () => {
    scale = 1;
    rebuildPages();
  });
  fitBtn.addEventListener("click", () => {
    const avail = Math.max(320, scroll.clientWidth - 48);
    scale = Math.max(0.5, Math.min(2.5, Math.round((avail / baseViewport.width) * 100) / 100));
    rebuildPages();
  });

  rebuildPages();

  return () => {
    disposed = true;
    observer?.disconnect();
    cancelActiveTasks();
    void loadingTask.destroy();
  };
}
