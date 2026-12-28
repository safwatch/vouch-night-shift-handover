(() => {
  "use strict";

  const PRIORITY_META = [
    { key: "act", label: "Act First (Urgent)" },
    { key: "pending", label: "Pending Follow-Up" },
    { key: "fyi", label: "FYI & Mistake Prevention" },
  ];

  const STATE_LABELS = {
    still_open: "Still Open",
    new_tonight: "New Tonight",
    newly_resolved: "Newly Resolved",
    resolved_earlier: "Resolved Earlier",
  };

  const els = {
    hotelMeta: document.getElementById("hotel-meta"),
    controlsForm: document.getElementById("controls-form"),
    morningDate: document.getElementById("morning-date"),
    generateBtn: document.getElementById("generate-btn"),
    quickDateBtns: Array.from(document.querySelectorAll(".chip-btn[data-date]")),
    hotelJson: document.getElementById("hotel-json"),
    eventsJson: document.getElementById("events-json"),
    proseText: document.getElementById("prose-text"),
    resetSampleBtn: document.getElementById("reset-sample-btn"),
    emptyFeedBtn: document.getElementById("empty-feed-btn"),
    statusBanner: document.getElementById("status-banner"),
    warningsSection: document.getElementById("warnings-section"),
    warningsList: document.getElementById("warnings-list"),
    handoverHeading: document.getElementById("handover-heading"),
    summaryCounts: document.getElementById("summary-counts"),
    itemsContainer: document.getElementById("items-container"),
    evidenceSubtitle: document.getElementById("evidence-subtitle"),
    evidenceContainer: document.getElementById("evidence-container"),
  };

  let sampleCache = null;
  let currentHandover = null;
  let selectedItemIndex = -1;
  let focusedRefId = null;
  let inFlightController = null;
  let activeRequestSeq = 0;

  function clearChildren(node) {
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function createEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) {
      el.textContent = String(text);
    }
    return el;
  }

  function setStatus(kind, message, onRetry) {
    clearChildren(els.statusBanner);
    if (!kind) {
      els.statusBanner.className = "status-banner hidden";
      return;
    }
    els.statusBanner.className = `status-banner ${kind}`;
    els.statusBanner.appendChild(createEl("span", "", message));
    if (typeof onRetry === "function") {
      const retryBtn = createEl("button", "secondary-btn", "Retry");
      retryBtn.type = "button";
      retryBtn.addEventListener("click", () => {
        void onRetry();
      });
      els.statusBanner.appendChild(retryBtn);
    }
  }

  function syncQuickDateHighlight(dateValue) {
    for (const btn of els.quickDateBtns) {
      btn.classList.toggle("active", btn.dataset.date === dateValue);
    }
  }

  function renderWarnings(warnings) {
    clearChildren(els.warningsList);
    if (!Array.isArray(warnings) || warnings.length === 0) {
      els.warningsSection.classList.add("hidden");
      return;
    }
    for (const warning of warnings) {
      els.warningsList.appendChild(createEl("li", "", warning));
    }
    els.warningsSection.classList.remove("hidden");
  }

  function renderEvidence(item, sources, activeRefId) {
    clearChildren(els.evidenceContainer);
    if (!item || !Array.isArray(item.refs) || item.refs.length === 0) {
      els.evidenceSubtitle.textContent = "Click any item or ref ID";
      els.evidenceContainer.appendChild(
        createEl(
          "p",
          "placeholder",
          "Every handover item traces back to verbatim input records. Select an item on the left to inspect its original source text.",
        ),
      );
      return;
    }

    els.evidenceSubtitle.textContent = `${item.refs.length} source record(s)`;

    for (const refId of item.refs) {
      const source = sources && sources[refId];
      const card = createEl(
        "article",
        `evidence-card${activeRefId === refId ? " focused" : ""}`,
      );

      const header = createEl("div", "evidence-header");
      header.appendChild(createEl("span", "evidence-id", refId));
      header.appendChild(
        createEl(
          "span",
          "muted",
          source
            ? source.kind === "prose"
              ? "Prose Log Excerpt"
              : "Structured Event"
            : "Missing Source",
        ),
      );
      card.appendChild(header);

      if (source) {
        const tags = createEl("div", "evidence-tags");
        if (source.timestamp) tags.appendChild(createEl("span", "evidence-tag", source.timestamp));
        if (source.shiftLabel) tags.appendChild(createEl("span", "evidence-tag", source.shiftLabel));
        if (source.shiftDate) {
          tags.appendChild(createEl("span", "evidence-tag", `Shift morning: ${source.shiftDate}`));
        }
        if (source.type) tags.appendChild(createEl("span", "evidence-tag", `Type: ${source.type}`));
        if (source.room) tags.appendChild(createEl("span", "evidence-tag", `Room ${source.room}`));
        if (source.guest) tags.appendChild(createEl("span", "evidence-tag", `Guest: ${source.guest}`));
        if (source.status) tags.appendChild(createEl("span", "evidence-tag", `Status: ${source.status}`));
        if (tags.childNodes.length > 0) {
          card.appendChild(tags);
        }

        // Strict XSS safety: render verbatim source text exclusively via textContent.
        card.appendChild(createEl("pre", "evidence-text", source.text));
      } else {
        card.appendChild(
          createEl("p", "placeholder", "No source text available for this reference ID."),
        );
      }

      els.evidenceContainer.appendChild(card);
    }
  }

  function clearDisplayedHandover(headingText, placeholderText) {
    currentHandover = null;
    selectedItemIndex = -1;
    focusedRefId = null;
    els.handoverHeading.textContent = headingText;
    clearChildren(els.summaryCounts);
    renderWarnings([]);
    clearChildren(els.itemsContainer);
    els.itemsContainer.appendChild(createEl("p", "placeholder", placeholderText));
    renderEvidence(null, {}, null);
  }

  function renderHandover(data) {
    currentHandover = data;
    els.handoverHeading.textContent = `Handover for ${data.morningDate} (07:00 cutoff)`;

    renderWarnings(data.warnings || []);
    clearChildren(els.summaryCounts);
    clearChildren(els.itemsContainer);

    const items = Array.isArray(data.items) ? data.items : [];
    const counts = { act: 0, pending: 0, fyi: 0 };
    for (const item of items) {
      if (counts[item.priority] !== undefined) counts[item.priority] += 1;
    }

    els.summaryCounts.appendChild(createEl("span", "count-pill act", `ACT: ${counts.act}`));
    els.summaryCounts.appendChild(
      createEl("span", "count-pill pending", `PENDING: ${counts.pending}`),
    );
    els.summaryCounts.appendChild(createEl("span", "count-pill fyi", `FYI: ${counts.fyi}`));

    if (items.length === 0) {
      selectedItemIndex = -1;
      focusedRefId = null;
      els.itemsContainer.appendChild(
        createEl(
          "p",
          "placeholder",
          "No handover items were produced for this selection. Check the warnings above before assuming the shift is clear.",
        ),
      );
      renderEvidence(null, data.sources || {}, null);
      return;
    }

    if (selectedItemIndex < 0 || selectedItemIndex >= items.length) {
      selectedItemIndex = 0;
      focusedRefId = items[0].refs && items[0].refs[0] ? items[0].refs[0] : null;
    }

    for (const group of PRIORITY_META) {
      const grouped = items
        .map((item, idx) => ({ item, idx }))
        .filter(({ item }) => item.priority === group.key);
      if (grouped.length === 0) continue;

      const section = createEl("section", "priority-group");
      section.appendChild(
        createEl("h3", `group-title ${group.key}`, `${group.label} (${grouped.length})`),
      );

      for (const { item, idx } of grouped) {
        const card = createEl(
          "article",
          `item-card priority-${item.priority}${idx === selectedItemIndex ? " selected" : ""}`,
        );
        card.tabIndex = 0;

        const selectThisItem = (refId) => {
          selectedItemIndex = idx;
          focusedRefId = refId || (item.refs && item.refs[0]) || null;
          renderHandover(currentHandover);
        };

        card.addEventListener("click", () => selectThisItem(null));
        card.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            selectThisItem(null);
          }
        });

        const meta = createEl("div", "item-meta");
        meta.appendChild(createEl("span", `badge badge-${item.priority}`, item.priority));
        meta.appendChild(
          createEl("span", "badge badge-state", STATE_LABELS[item.state] || item.state),
        );
        card.appendChild(meta);

        // Strict XSS safety: item text rendered via textContent only.
        card.appendChild(createEl("p", "item-text", item.text));

        const refsRow = createEl("div", "refs-row");
        for (const refId of item.refs || []) {
          const refBtn = createEl(
            "button",
            `ref-btn${idx === selectedItemIndex && focusedRefId === refId ? " active" : ""}`,
            refId,
          );
          refBtn.type = "button";
          refBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            selectThisItem(refId);
          });
          refsRow.appendChild(refBtn);
        }
        card.appendChild(refsRow);

        section.appendChild(card);
      }

      els.itemsContainer.appendChild(section);
    }

    renderEvidence(items[selectedItemIndex], data.sources || {}, focusedRefId);
  }

  function applySampleToInputs(sample) {
    els.hotelJson.value = JSON.stringify(sample.hotel, null, 2);
    els.eventsJson.value = JSON.stringify(sample.events, null, 2);
    els.proseText.value = sample.proseText;
    els.hotelMeta.textContent = `${sample.hotel.name} (${sample.hotel.id}) · Timezone ${sample.hotel.timezone} · ${sample.events.length} structured events + free-text log`;
  }

  async function runHandover() {
    const morningDate = els.morningDate.value.trim();
    syncQuickDateHighlight(morningDate);
    const requestSeq = ++activeRequestSeq;

    if (inFlightController) {
      inFlightController.abort();
      inFlightController = null;
    }

    let hotel;
    let events;
    try {
      hotel = JSON.parse(els.hotelJson.value);
    } catch {
      clearDisplayedHandover(
        `Handover for ${morningDate || "selected date"} — invalid input`,
        "Previous handover cleared. Fix the malformed Hotel JSON in the input drawer and retry.",
      );
      setStatus("error", "Hotel JSON is malformed. Fix the JSON in the input drawer and retry.", runHandover);
      return;
    }

    try {
      events = JSON.parse(els.eventsJson.value);
    } catch {
      clearDisplayedHandover(
        `Handover for ${morningDate || "selected date"} — invalid input`,
        "Previous handover cleared. Fix the malformed Events JSON in the input drawer and retry.",
      );
      setStatus("error", "Events JSON is malformed. Fix the JSON in the input drawer and retry.", runHandover);
      return;
    }

    const payload = {
      hotel,
      events,
      proseText: els.proseText.value,
      morningDate,
    };

    const controller = new AbortController();
    inFlightController = controller;

    els.generateBtn.disabled = true;
    clearDisplayedHandover(
      `Loading handover for ${morningDate} (07:00 cutoff)…`,
      `Generating 07:00 handover for ${morningDate}…`,
    );
    setStatus("loading", `Generating 07:00 handover for ${morningDate}…`, null);

    try {
      const response = await fetch("/handover", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (requestSeq !== activeRequestSeq) {
        return;
      }

      const responseText = await response.text();
      let body;
      try {
        body = JSON.parse(responseText);
      } catch {
        body = null;
      }

      if (!response.ok) {
        const msg =
          (body && body.message) ||
          `Request failed with HTTP ${response.status}.`;
        const reqId = body && body.requestId ? ` (requestId: ${body.requestId})` : "";
        clearDisplayedHandover(
          `Handover for ${morningDate} — failed to load`,
          `Could not load the handover for ${morningDate}. Previous results were cleared so stale data is not acted on — use Retry above.`,
        );
        setStatus("error", `Error ${response.status}: ${msg}${reqId}`, runHandover);
        return;
      }

      setStatus(null, "", null);
      renderHandover(body);
    } catch (err) {
      if ((err && err.name === "AbortError") || requestSeq !== activeRequestSeq) {
        return;
      }
      clearDisplayedHandover(
        `Handover for ${morningDate} — network error`,
        `Could not reach the handover service for ${morningDate}. Previous results were cleared so stale data is not acted on — use Retry above.`,
      );
      setStatus(
        "error",
        `Network error while generating handover: ${err instanceof Error ? err.message : String(err)}`,
        runHandover,
      );
    } finally {
      if (requestSeq === activeRequestSeq) {
        els.generateBtn.disabled = false;
      }
    }
  }

  async function init() {
    setStatus("loading", "Loading sample hotel feed…", false);
    try {
      const res = await fetch("/api/sample");
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      sampleCache = await res.json();
      applySampleToInputs(sampleCache);
      syncQuickDateHighlight(els.morningDate.value);
      setStatus(null, "", false);
      await runHandover();
    } catch (err) {
      els.hotelMeta.textContent = "Failed to load sample hotel data";
      clearDisplayedHandover(
        "Handover unavailable",
        "Sample hotel data failed to load. Use Retry above to try again.",
      );
      setStatus(
        "error",
        `Could not load sample hotel feed (${err instanceof Error ? err.message : String(err)}).`,
        init,
      );
    }
  }

  els.controlsForm.addEventListener("submit", (ev) => {
    ev.preventDefault();
    void runHandover();
  });

  for (const btn of els.quickDateBtns) {
    btn.addEventListener("click", () => {
      els.morningDate.value = btn.dataset.date || "2026-05-30";
      syncQuickDateHighlight(els.morningDate.value);
      void runHandover();
    });
  }

  els.morningDate.addEventListener("change", () => {
    syncQuickDateHighlight(els.morningDate.value);
  });

  els.resetSampleBtn.addEventListener("click", () => {
    if (sampleCache) {
      applySampleToInputs(sampleCache);
      setStatus(null, "", false);
    }
  });

  els.emptyFeedBtn.addEventListener("click", () => {
    els.eventsJson.value = "[]";
    els.proseText.value = "";
    void runHandover();
  });

  void init();
})();
