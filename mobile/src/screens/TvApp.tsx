import { Ionicons } from "@expo/vector-icons";
import AsyncStorage from "@react-native-async-storage/async-storage";
import Constants from "expo-constants";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { LinearGradient } from "expo-linear-gradient";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  BackHandler,
  FlatList,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  findNodeHandle,
} from "react-native";
import type { ColorValue } from "react-native";
import { Player } from "../components/Player";
import type { PlayerHandle, PlayerProgress } from "../components/Player";
import { useCatalog } from "../lib/catalog";
import {
  displayTitle,
  Drama,
  extractYouTubeId,
  normalize,
  seriesStartId,
  titleKey,
} from "../lib/dramas";
import { openInYouTube, youtubeThumbnailUrl } from "../lib/youtube";
import { clearHistory, recordWatch } from "../lib/storage";
import { clearTvPlaybackProgress, getTvPlaybackProgress, saveTvPlaybackProgress } from "../lib/tvPlaybackProgress";
import { color, font } from "../theme";

type TvPage = "home" | "browse" | "library" | "settings" | "details" | "player";
type NavItem = "home" | "browse" | "library" | "settings";

const TV_SAFE = 34;
const TV_GOLD = "#D8B15A";

/* ============================================================
   Android TV focus plumbing (no TV fork APIs — everything this
   app needs ships in the stock react-native package):
   1. Every focusable Pressable hooks `onFocus`:
      • records which element is focused (for the search-trap logic)
      • scrolls its ancestor scroll container so the focused card
        is always visible (RN does NOT do this automatically).
   2. Android's native D-pad focus engine moves focus between
     focusable views; we seed it with `hasTVPreferredFocus` on one
     element per screen so the remote can never be "dead".
   ============================================================ */

type TvScrollable = {
  ref: any;
  kind: "scroll" | "flatlist";
  axis?: "x" | "y";
  cols?: number;
  rowStride?: number;
};

const tvScrollables = new Map<string, TvScrollable>();
let tvLastFocusedKey = "";

function measureWithin(itemRef: any, ancestorRef: any): Promise<{ x: number; y: number } | null> {
  return new Promise((resolve) => {
    const node = itemRef && itemRef.current;
    const ancestor = ancestorRef && ancestorRef.current;
    if (!node || !ancestor) {
      resolve(null);
      return;
    }
    let handle: number | null = null;
    try {
      handle = findNodeHandle(ancestor);
    } catch {
      handle = null;
    }
    if (handle == null) {
      resolve(null);
      return;
    }
    try {
      node.measureLayout(handle, (x: number, y: number) => resolve({ x, y }), () => resolve(null));
    } catch {
      resolve(null);
    }
  });
}

function tvRequestFocus(ref: any): boolean {
  const el = ref && ref.current;
  if (!el) return false;
  try {
    if (typeof el.requestTVFocus === "function") {
      el.requestTVFocus();
      return true;
    }
  } catch {}
  return false;
}

/** React Native has setImmediate; browsers (the web preview) do not. */
function tvLater(fn: () => void): void {
  if (typeof setImmediate === "function") {
    setImmediate(fn);
    return;
  }
  setTimeout(fn, 0);
}

function formatPlayerTime(seconds: number): string {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function tvScrollIntoView(itemRef: any, scrollIds: string | string[] | undefined, index?: number) {
  if (!scrollIds) return;
  const ids = typeof scrollIds === "string" ? [scrollIds] : scrollIds;
  tvLater(() => {
    void (async () => {
      for (const id of ids) {
        const entry = tvScrollables.get(id);
        if (!entry) continue;
        if (entry.kind === "flatlist") {
          const ref: any = entry.ref;
          if (typeof index === "number" && ref && typeof ref.scrollToOffset === "function") {
            const row = Math.floor(index / Math.max(1, entry.cols ?? 1));
            ref.scrollToOffset({ offset: Math.max(0, row * (entry.rowStride ?? 0)), animated: true });
          }
          continue;
        }
        const pos = await measureWithin(itemRef, entry.ref);
        if (!pos) continue;
        try {
          if (entry.axis === "y") entry.ref.scrollTo({ y: Math.max(0, pos.y - 110), animated: true });
          else entry.ref.scrollTo({ x: Math.max(0, pos.x - 250), animated: true });
        } catch {}
      }
    })();
  });
}

function useTvItem(
  focusKey: string,
  opts?: { scrollIds?: string | string[]; itemIndex?: number; onFocusCb?: () => void; onBlurCb?: () => void },
) {
  const ref = useRef<any>(null);
  const onFocus = () => {
    tvLastFocusedKey = focusKey;
    opts?.onFocusCb?.();
    tvScrollIntoView(ref, opts?.scrollIds, opts?.itemIndex);
  };
  const onBlur = () => {
    opts?.onBlurCb?.();
  };
  return { ref, onFocus, onBlur };
}

// Extra props Android TV accepts on the native element that typescript's
// PressableProps definition does not declare.
const tvFocusProps = (autoFocus: boolean) => (autoFocus ? ({ hasTVPreferredFocus: true } as any) : {});

/* ============================ component ============================ */

export function TvApp() {
  const { width, height } = useWindowDimensions();
  const {
    catalog,
    rows,
    series,
    categories,
    episodeCounts,
    heroCandidates,
    loading,
    error,
    refresh,
    groupFor,
    isSaved,
    toggleSaved,
    myList,
  } = useCatalog();
  const [page, setPage] = useState<TvPage>("home");
  const [detailsFrom, setDetailsFrom] = useState<NavItem>("home");
  const [nav, setNav] = useState<NavItem>("home");
  const [selected, setSelected] = useState<Drama | null>(null);
  const [episode, setEpisode] = useState<Drama | null>(null);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<string | null>(null);
  const [playerFailed, setPlayerFailed] = useState(false);
  const [showKb, setShowKb] = useState(false);
  const searchRef = useRef<any>(null);
  const [heroIndex, setHeroIndex] = useState(0);
  const [heroBackdrop, setHeroBackdrop] = useState<string | null>(null);
  const [heroWide, setHeroWide] = useState(true);
  const [dataSaver, setDataSaver] = useState(false);
  const [autoNext, setAutoNext] = useState(true);
  const [historyCleared, setHistoryCleared] = useState(false);
  const playerRef = useRef<PlayerHandle>(null);
  const [playerProgress, setPlayerProgress] = useState<PlayerProgress>({ currentTime: 0, duration: 0, state: -1 });
  const [showPlayerControls, setShowPlayerControls] = useState(true);
  const pendingResumeSecondsRef = useRef(0);
  const lastSavedProgressRef = useRef("");
  const [detailResume, setDetailResume] = useState<{ episode: Drama; seconds: number; duration: number } | null>(null);

  useEffect(() => {
    void Promise.all([
      AsyncStorage.getItem("ctv.tv.dataSaver"),
      AsyncStorage.getItem("ctv.tv.autoNext"),
    ]).then(([saver, next]) => {
      if (saver === "1") setDataSaver(true);
      if (next === "0") setAutoNext(false);
    });
  }, []);

  useEffect(() => {
    if (page !== "player") return;
    const tag = "tv-player";
    void activateKeepAwakeAsync(tag).catch(() => {});
    if (episode) void recordWatch(episode, currentGroup.length).catch(() => {});
    return () => { void deactivateKeepAwake(tag).catch(() => {}); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, episode?.id]);

  // Android TV's hardware Back key must follow the same screen stack as the on-screen Back button.
  useEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (showKb) {
        closeKb();
        return true;
      }
      if (page === "player") {
        setPage("details");
        return true;
      }
      if (page === "details") {
        backFromDetails();
        return true;
      }
      if (page !== "home") {
        openNav("home");
        return true;
      }
      return false;
    });
    return () => subscription.remove();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, detailsFrom, nav, showKb]);

  const heroItems = useMemo(() => {
    const picks = heroCandidates.slice(0, 5);
    return (picks.length ? picks : series.slice(0, 5).map((group) => group[0])).filter((x): x is Drama => !!x);
  }, [heroCandidates, series]);
  const hero = heroItems[heroIndex % Math.max(1, heroItems.length)] ?? null;

  // Big-screen backdrop: YouTube maxres (1280x720) when available, otherwise the archive still.
  useEffect(() => {
    if (!hero) {
      setHeroBackdrop(null);
      return;
    }
    const id = extractYouTubeId(hero.youtube);
    const wide = !!id && !dataSaver;
    setHeroWide(wide);
    setHeroBackdrop(wide ? `https://i.ytimg.com/vi/${id}/maxresdefault.jpg` : hero.image || null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hero?.id, dataSaver]);
  const featured = useMemo(() => {
    const ids = catalog?.featuredIds ?? [];
    const picks = ids.map((id) => rows.find((row) => row.id === id)).filter((x): x is Drama => !!x);
    return picks.length ? picks : series.slice(0, 12).map((group) => group[0]);
  }, [catalog?.featuredIds, rows, series]);

  const library = useMemo(
    () => series.map((group) => group[0]).filter((drama): drama is Drama => !!drama && myList.includes(titleKey(drama))),
    [series, myList]
  );

  const filtered = useMemo(() => {
    const q = normalize(query);
    return series
      .map((group) => group[0])
      .filter((drama) => !!drama)
      .filter((drama) => !category || drama.type === category)
      .filter((drama) => {
        if (!q) return true;
        const group = series.find((items) => items.some((item) => item.id === drama.id)) ?? [drama];
        return group.flatMap((item) => [item.title, item.series, item.cast, item.year, item.urdu]).some((value) => normalize(value).includes(q));
      });
  }, [series, query, category]);

  const openDetails = (drama: Drama) => {
    setDetailsFrom(page === "browse" || page === "library" ? page : "home");
    setSelected(drama);
    setEpisode(null);
    setPage("details");
  };

  const launchEpisode = (ep: Drama, resumeAt = 0) => {
    pendingResumeSecondsRef.current = resumeAt;
    lastSavedProgressRef.current = "";
    setPlayerProgress({ currentTime: resumeAt, duration: 0, state: -1 });
    setPlayerFailed(false);
    setShowPlayerControls(true);
    setEpisode(ep);
    setPage("player");
  };

  const playDrama = (drama: Drama) => {
    const startId = seriesStartId(rows, drama);
    const first = rows.find((row) => row.id === startId) ?? drama;
    setSelected(drama);
    launchEpisode(first, 0);
  };

  const openNav = (next: NavItem) => {
    setNav(next);
    setPage(next);
    setSelected(null);
    setEpisode(null);
    setShowKb(false);
  };

  const backFromDetails = () => {
    setPage(detailsFrom);
    setNav(detailsFrom);
  };

  const closeKb = () => {
    setShowKb(false);
    tvRequestFocus(searchRef);
  };

  const currentGroup = selected ? groupFor(selected) : [];
  const currentIndex = episode ? currentGroup.findIndex((item) => item.id === episode.id) : -1;
  const nextEpisode = autoNext && currentIndex >= 0 && currentIndex < currentGroup.length - 1 ? currentGroup[currentIndex + 1] : null;
  const videoId = episode ? extractYouTubeId(episode.youtube) : null;

  useEffect(() => {
    if (page !== "details" || !selected) {
      setDetailResume(null);
      return;
    }
    let active = true;
    void (async () => {
      for (const ep of currentGroup) {
        const id = extractYouTubeId(ep.youtube);
        if (!id) continue;
        const saved = await getTvPlaybackProgress(id);
        if (!active) return;
        if (saved && saved.currentTime > 5) {
          setDetailResume({ episode: ep, seconds: saved.currentTime, duration: saved.duration });
          return;
        }
      }
      if (active) setDetailResume(null);
    })();
    return () => { active = false; };
  }, [page, selected?.id, currentGroup]);

  const cardWidth = Math.max(220, Math.min(360, Math.round((width - 320) / 5)));
  const gridCols = Math.max(1, Math.floor((width - 210) / (cardWidth + 14)));
  const gridRowStride = Math.round(cardWidth * 0.5625) + 82;

  return (
    <View style={[styles.screen, page === "player" && styles.fullscreenScreen]}>
      {page !== "player" ? <View style={styles.sidebar}>
          <View style={styles.brandMark}>
            <View style={styles.brandGlyph}><Ionicons name="tv-outline" size={20} color="#000" /><View style={styles.brandPlay}><Ionicons name="play" size={9} color="#000" /></View></View>
            <Text style={styles.brandText}>CLASSIC TV<Text style={styles.brandPakistan}> PAKISTAN</Text></Text>
          </View>
          <View style={styles.navItems}>
            <NavButton label="Home" icon="home-outline" active={nav === "home" && page !== "details"} autoFocus={page === "home" && !hero && !showKb} onPress={() => openNav("home")} />
            <NavButton label="Browse" icon="grid-outline" active={nav === "browse" || page === "details"} onPress={() => openNav("browse")} showKb={showKb} />
            <NavButton label="My List" icon="bookmark-outline" active={nav === "library"} onPress={() => openNav("library")} showKb={showKb} />
            <NavButton label="Settings" icon="settings-outline" active={page === "settings"} onPress={() => openNav("settings")} showKb={showKb} />
          </View>
          <View style={styles.sidebarFooter}>
            <Text style={styles.sidebarCaption}>THE ARCHIVE</Text>
            <Text style={styles.sidebarSmall}>Classic Pakistani television, all in one place.</Text>
            {catalog?.stale ? <Text style={styles.offline}>Offline catalogue</Text> : null}
          </View>
        </View> : null}

        <View style={[styles.main, page === "player" && styles.fullscreenMain]}>
          {page !== "player" ? <View style={styles.topline}>
            <View style={styles.toplineLeft}>
              <Text style={[styles.pageLabel, page === "home" && styles.appName]}>{page === "details" ? "TITLE DETAILS" : page === "browse" ? "EXPLORE THE ARCHIVE" : page === "library" ? "YOUR SAVED TITLES" : page === "settings" ? "SETTINGS" : "CLASSIC TV PAKISTAN"}</Text>
              {page === "home" ? <Text style={styles.appTag}>FEATURED IN THE ARCHIVE</Text> : null}
            </View>
            <View style={styles.topRight}>
              <Text style={styles.countText}>{rows.length.toLocaleString()} archive entries</Text>
              <View style={styles.statusDot} />
            </View>
          </View> : null}

          {page === "home" ? (
            <ScrollView
              ref={(r) => { if (r) tvScrollables.set("homeScroll", { ref: r, kind: "scroll", axis: "y" }); }}
              style={styles.pageScroll}
              contentContainerStyle={styles.homeContent}
              showsVerticalScrollIndicator={false}
            >
              {hero ? (
                <View style={[styles.hero, { minHeight: Math.min(620, Math.max(360, height * 0.62)) }]}>
                  {heroBackdrop ? (
                    <>
                      <Image source={{ uri: heroBackdrop }} style={styles.heroBackdropBlur} resizeMode="cover" blurRadius={18} />
                      <Image
                        source={{ uri: heroBackdrop }}
                        style={styles.heroImage}
                        resizeMode={heroWide ? "cover" : "contain"}
                        onError={() => { if (heroBackdrop !== hero.image) { setHeroBackdrop(hero.image || null); setHeroWide(false); } }}
                      />
                    </>
                  ) : null}
                  <LinearGradient colors={["rgba(5,6,6,0.05)", "rgba(5,6,6,0.18)", "rgba(5,6,6,0.86)", "#050606"]} style={styles.heroScrim} />
                  <View style={styles.heroCopy}>
                    <Text style={styles.heroTitle} numberOfLines={2}>{displayTitle(hero)}</Text>
                    {hero.urdu ? <Text style={styles.urduTitle}>{hero.urdu}</Text> : null}
                    <Text style={styles.heroMeta}>{[hero.year, hero.type, episodeCounts[hero.id] ? `${episodeCounts[hero.id]} episodes` : "", hero.writer ? `Written by ${hero.writer}` : ""].filter(Boolean).join("  •  ")}</Text>
                    <Text style={styles.heroDescription} numberOfLines={2}>{hero.description || "A classic Pakistani television title from the archive."}</Text>
                    <View style={styles.actions}>
                      <ActionButton label="Play" icon="play" primary autoFocus={page === "home" && !!hero && !showKb} showKb={showKb} scrollIds="homeScroll" onPress={() => playDrama(hero)} />
                      <ActionButton label={isSaved(hero) ? "In My List" : "My List"} icon={isSaved(hero) ? "bookmark" : "bookmark-outline"} showKb={showKb} scrollIds="homeScroll" onPress={() => { void toggleSaved(hero); }} />
                      <ActionButton label="Details" icon="information-circle-outline" showKb={showKb} scrollIds="homeScroll" onPress={() => openDetails(hero)} />
                    </View>
                  </View>
                  <View style={styles.heroCarousel}>
                    <TvPress focusKey="heroPrev" showKb={showKb} onPress={() => setHeroIndex((i) => (i - 1 + heroItems.length) % Math.max(1, heroItems.length))} style={styles.heroNavKey} focusedStyle={styles.heroNavKeyFocused}>
                      <Ionicons name="chevron-back" size={20} color="#fff" />
                    </TvPress>
                    {heroItems.map((item, i) => (
                      <TvPress key={item.id} focusKey={`heroDot:${i}`} showKb={showKb} onPress={() => setHeroIndex(i)} style={[styles.heroDot, i === heroIndex && styles.heroDotActive]} focusedStyle={styles.heroDotFocused} />
                    ))}
                    <TvPress focusKey="heroNext" showKb={showKb} onPress={() => setHeroIndex((i) => (i + 1) % Math.max(1, heroItems.length))} style={styles.heroNavKey} focusedStyle={styles.heroNavKeyFocused}>
                      <Ionicons name="chevron-forward" size={20} color="#fff" />
                    </TvPress>
                  </View>
                </View>
              ) : (
                <View style={styles.emptyHero}><Text style={styles.heroTitle}>{loading ? "Loading the archive…" : "Classic TV Pakistan"}</Text><Text style={styles.bodyText}>{error ?? "Browse the collection of classic Pakistani television."}</Text></View>
              )}
              {loading && !catalog ? <Text style={styles.bodyText}>Connecting to the archive…</Text> : null}
              <Shelf title="Featured classics" subtitle="A selection from the archive" scrollId="rail:featured" items={featured} cardWidth={cardWidth} episodeCounts={episodeCounts} pageScrollId="homeScroll" onSelect={openDetails} onPlay={playDrama} showKb={showKb} />
              {categories.map((cat) => {
                const items = series.filter((group) => group[0]?.type === cat).slice(0, 14).map((group) => group[0]);
                return items.length ? <Shelf key={cat} title={cat} scrollId={`rail:${cat}`} items={items} cardWidth={cardWidth} episodeCounts={episodeCounts} pageScrollId="homeScroll" onSelect={openDetails} onPlay={playDrama} showKb={showKb} /> : null;
              })}
              {error && !catalog ? <ActionButton label="Retry loading archive" icon="refresh" onPress={refresh} showKb={showKb} /> : null}
            </ScrollView>
          ) : null}

          {page === "browse" ? (
            <View style={styles.fill}>
              <View style={styles.searchBox}>
                <Ionicons name="search" size={22} color={color.muted} />
                <TvPress
                  focusKey="search"
                  innerRef={searchRef}
                  autoFocus
                  showKb={showKb}
                  onPress={() => setShowKb(true)}
                  style={styles.searchZone}
                  focusedStyle={styles.focused}
                >
                  <Text numberOfLines={1} style={[styles.searchZoneText, !query && styles.searchPlaceholder]}>{query || "Search dramas, actors, years…"}</Text>
                  {!query ? <Ionicons name="pencil" size={17} color={color.dim} /> : <Ionicons name="close" size={18} color={color.muted} />}
                </TvPress>
                {query ? (
                  <TvPress
                    focusKey="clearSearch"
                    showKb={showKb}
                    onPress={() => setQuery("")}
                    style={styles.clearButton}
                    focusedStyle={styles.focused}
                  >
                    <Ionicons name="close" size={20} color={color.text} />
                  </TvPress>
                ) : null}
              </View>
              <ScrollView
                horizontal
                style={styles.chipsScroll}
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.chips}
                ref={(r) => { if (r) tvScrollables.set("chips", { ref: r, kind: "scroll", axis: "x" }); }}
              >
                <FilterButton label="All" active={!category} onPress={() => setCategory(null)} showKb={showKb} />
                {categories.map((cat) => <FilterButton key={cat} label={cat} active={category === cat} onPress={() => setCategory(category === cat ? null : cat)} showKb={showKb} />)}
              </ScrollView>
              <FlatList
                ref={(r: any) => {
                  if (r) tvScrollables.set("browseGrid", { ref: r, kind: "flatlist", cols: gridCols, rowStride: gridRowStride });
                }}
                style={styles.pageScroll}
                contentContainerStyle={styles.browseGridContent}
                data={filtered}
                keyExtractor={(drama) => String(drama.id)}
                numColumns={gridCols}
                key={gridCols}
                renderItem={({ index, item: drama }) => (
                  <PosterTile
                    drama={drama}
                    width={cardWidth}
                    episodeCount={episodeCounts[drama.id] ?? 1}
                    index={index}
                    scrollId="browseGrid"
                    onPress={() => openDetails(drama)}
                    onPlay={() => playDrama(drama)}
                  />
                )}
                removeClippedSubviews={false}
                initialNumToRender={gridCols * 5}
                maxToRenderPerBatch={gridCols * 2}
                windowSize={9}
                updateCellsBatchingPeriod={50}
                showsVerticalScrollIndicator={false}
                ListEmptyComponent={<Text style={styles.bodyText}>{loading ? "Loading titles…" : "No titles match this search."}</Text>}
              />
            </View>
          ) : null}

          {page === "settings" ? (
            <ScrollView
              ref={(r) => { if (r) tvScrollables.set("settingsScroll", { ref: r, kind: "scroll", axis: "y" }); }}
              style={styles.pageScroll}
              contentContainerStyle={styles.settingsContent}
            >
              <View style={styles.settingsHead}>
                <View style={styles.infoMark}><Ionicons name="settings-outline" size={28} color="#000" /></View>
                <View><Text style={styles.infoTitle}>Settings</Text><Text style={styles.infoSubtitle}>Classic TV Pakistan · TV edition {Constants.expoConfig?.version ?? "1.0.5"}</Text></View>
              </View>
              <View style={styles.infoCard}>
                <Text style={styles.infoCardTitle}>PLAYBACK</Text>
                <SettingRow icon="play-forward-outline" label="Autoplay next episode" value={autoNext ? "On" : "Off"} autoFocus onPress={() => { const next = !autoNext; setAutoNext(next); void AsyncStorage.setItem("ctv.tv.autoNext", next ? "1" : "0"); }} scrollIds="settingsScroll" />
                <SettingRow icon="archive-outline" label="Video source" value="YouTube · data saver supports lighter artwork" onPress={() => {}} scrollIds="settingsScroll" />
              </View>
              <View style={styles.infoCard}>
                <Text style={styles.infoCardTitle}>APPEARANCE & DATA</Text>
                <SettingRow icon="save-outline" label="Data saver (lighter artwork)" value={dataSaver ? "On" : "Off"} onPress={() => { const next = !dataSaver; setDataSaver(next); void AsyncStorage.setItem("ctv.tv.dataSaver", next ? "1" : "0"); }} scrollIds="settingsScroll" />
                <SettingRow icon="trash-outline" label="Clear watch history" value={historyCleared ? "Cleared" : "Remove saved history"} onPress={() => { void clearHistory().then(async () => { const ids = Array.from(new Set(rows.map((r) => extractYouTubeId(r.youtube)).filter((id): id is string => !!id))); await Promise.all(ids.map((id) => clearTvPlaybackProgress(id))); setHistoryCleared(true); }); }} scrollIds="settingsScroll" />
              </View>
              <View style={styles.infoCard}>
                <Text style={styles.infoCardTitle}>CATALOGUE & UPDATES</Text>
                <SettingRow icon="refresh-outline" label="Update catalogue" value={loading ? "Updating…" : "Fetch latest archive"} onPress={() => { void refresh(); }} scrollIds="settingsScroll" />
                <SettingRow icon="information-circle-outline" label="About this TV app" value={`${rows.length.toLocaleString()} archive entries`} onPress={() => {}} scrollIds="settingsScroll" />
              </View>
              <Text style={styles.bodyText}>Remote: arrows move · OK selects · Back goes to the previous screen.</Text>
            </ScrollView>
          ) : null}

          {page === "library" ? (
            <ScrollView
              ref={(r) => { if (r) tvScrollables.set("libraryScroll", { ref: r, kind: "scroll", axis: "y" }); }}
              style={styles.pageScroll}
              contentContainerStyle={styles.grid}
            >
              {library.map((drama, i) => (
                <PosterTile key={drama.id} drama={drama} width={cardWidth} episodeCount={episodeCounts[drama.id] ?? 1} scrollId="libraryScroll" index={i} autoFocus={i === 0 && library.length > 0} showKb={showKb} onPress={() => openDetails(drama)} onPlay={() => playDrama(drama)} />
              ))}
              {!library.length ? <View style={styles.emptyState}><Ionicons name="bookmark-outline" size={38} color={color.muted} /><Text style={styles.sectionTitle}>Your list is empty</Text><Text style={styles.bodyText}>Open a title and choose “My List” to save it here.</Text><ActionButton label="Browse archive" icon="grid-outline" autoFocus onPress={() => openNav("browse")} showKb={showKb} /></View> : null}
            </ScrollView>
          ) : null}

          {page === "details" && selected ? (
            <ScrollView
              ref={(r) => { if (r) tvScrollables.set("detailsScroll", { ref: r, kind: "scroll", axis: "y" }); }}
              style={styles.pageScroll}
              contentContainerStyle={styles.detailContent}
            >
              <View style={styles.detailHero}>
                {selected.image ? <Image source={{ uri: selected.image }} style={styles.detailImage} resizeMode="cover" /> : <View style={styles.detailImage} />}
                <View style={styles.detailCopy}>
                  <Text style={styles.eyebrow}>{selected.type.toUpperCase()}</Text>
                  <Text style={styles.detailTitle}>{displayTitle(selected)}</Text>
                  {selected.urdu ? <Text style={styles.urduTitle}>{selected.urdu}</Text> : null}
                  <Text style={styles.heroMeta}>{[selected.year, currentGroup.length > 1 ? `${currentGroup.length} episodes` : "Classic archive"].filter(Boolean).join("  •  ")}</Text>
                  <Text style={styles.description} numberOfLines={5}>{selected.description || "A title from the Classic TV Pakistan archive."}</Text>
                  <View style={styles.actions}>
                    <ActionButton label="Play" icon="play" primary onPress={() => playDrama(selected)} autoFocus showKb={showKb} />
                    <ActionButton label={isSaved(selected) ? "In My List" : "My List"} icon={isSaved(selected) ? "bookmark" : "bookmark-outline"} onPress={() => void toggleSaved(selected)} showKb={showKb} />
                    <ActionButton label="Back" icon="arrow-back" onPress={backFromDetails} showKb={showKb} />
                  </View>
                </View>
              </View>
              {detailResume ? (
                <View style={styles.resumeCard}>
                  {detailResume.episode.image ? <Image source={{ uri: detailResume.episode.image }} style={styles.resumeImage} resizeMode="cover" /> : <View style={styles.resumeImage} />}
                  <View style={styles.resumeCopy}>
                    <Text style={styles.resumeEyebrow}>CONTINUE WATCHING</Text>
                    <Text style={styles.resumeTitle} numberOfLines={1}>{displayTitle(detailResume.episode)}</Text>
                    <View style={styles.resumeTrack}>
                      <View style={[styles.resumeFill, { width: `${detailResume.duration > 0 ? Math.max(0, Math.min(100, detailResume.seconds / detailResume.duration * 100)) : 0}%` }]} />
                    </View>
                    <Text style={styles.resumeTime}>{formatPlayerTime(detailResume.seconds)} watched</Text>
                  </View>
                  <ActionButton label="Resume" icon="play" primary onPress={() => launchEpisode(detailResume.episode, detailResume.seconds)} showKb={showKb} />
                  <ActionButton label="Start Over" icon="refresh" onPress={() => { const id = extractYouTubeId(detailResume.episode.youtube); if (id) void clearTvPlaybackProgress(id); launchEpisode(detailResume.episode, 0); }} showKb={showKb} />
                </View>
              ) : null}
              {currentGroup.length > 1 ? <Shelf title="Episodes" scrollId="rail:episodes" items={currentGroup} cardWidth={cardWidth} pageScrollId="detailsScroll" episodeCounts={episodeCounts} onSelect={(ep) => launchEpisode(ep, 0)} onPlay={(ep) => launchEpisode(ep, 0)} compact showKb={showKb} /> : null}
            </ScrollView>
          ) : null}

          {page === "player" && selected && episode ? (
            <View style={styles.playerPage}>
              <View style={styles.playerFrame}>
                {videoId && !playerFailed ? (
                  <Player
                    ref={playerRef}
                    key={videoId}
                    videoId={videoId}
                    onReady={() => {
                      setShowPlayerControls(true);
                      const seconds = pendingResumeSecondsRef.current;
                      if (seconds > 0) {
                        pendingResumeSecondsRef.current = 0;
                        setTimeout(() => playerRef.current?.seekBy(seconds), 700);
                      }
                    }}
                    onProgress={(progress) => {
                      setPlayerProgress(progress);
                      if (videoId && progress.currentTime > 0 && progress.duration > 0) {
                        const bucket = Math.floor(progress.currentTime / 5);
                        const saveKey = `${videoId}:${bucket}`;
                        if (saveKey !== lastSavedProgressRef.current) {
                          lastSavedProgressRef.current = saveKey;
                          void saveTvPlaybackProgress(videoId, progress.currentTime, progress.duration);
                        }
                      }
                    }}
                    onError={() => setPlayerFailed(true)}
                    onEnded={() => { if (nextEpisode) launchEpisode(nextEpisode, 0); }}
                  />
                ) : (
                  <View style={styles.playerError}>
                    <Ionicons name="logo-youtube" size={44} color="#FF5252" />
                    <Text style={styles.sectionTitle}>Playback unavailable here</Text>
                    <Text style={styles.bodyText}>Try another episode or check the YouTube link.</Text>
                    <ActionButton label="Back to episodes" icon="arrow-back" onPress={() => setPage("details")} autoFocus={false} showKb={showKb} />
                    {videoId ? <ActionButton label="Watch on YouTube" icon="logo-youtube" onPress={() => void openInYouTube(videoId)} autoFocus showKb={showKb} /> : null}
                  </View>
                )}
                {showPlayerControls && videoId && !playerFailed ? (
                  <View style={styles.playerOverlayControls} pointerEvents="box-none">
                    <View style={styles.playerMenuTop}>
                      <Text style={styles.playerHeading} numberOfLines={1}>{displayTitle(selected)}{episode.episode ? ` · Episode ${episode.episode}` : ""}</Text>
                      <PlayerMenuButton label="EPISODES" icon="list" onPress={() => setPage("details")} showKb={showKb} />
                    </View>
                    <View style={styles.playerBottomControls}>
                      <View style={styles.playerProgressRow}>
                        <Text style={styles.playerTime}>{formatPlayerTime(playerProgress.currentTime)}</Text>
                        <View style={styles.playerProgressTrack}>
                          <View style={[styles.playerProgressFill, { width: `${playerProgress.duration > 0 ? Math.max(0, Math.min(100, playerProgress.currentTime / playerProgress.duration * 100)) : 0}%` as `${number}%` }]} />
                        </View>
                        <Text style={styles.playerTime}>{formatPlayerTime(playerProgress.duration)}</Text>
                      </View>
                      <View style={styles.playerActionsRow}>
                        <PlayerMenuButton label="BACK 10s" icon="play-back" onPress={() => playerRef.current?.seekBy(-10)} showKb={showKb} />
                        <PlayerMenuButton label={playerProgress.state === 1 ? "PAUSE" : "PLAY"} icon={playerProgress.state === 1 ? "pause" : "play"} onPress={() => playerRef.current?.playPause()} preferred showKb={showKb} />
                        <PlayerMenuButton label="FORWARD 10s" icon="play-forward" onPress={() => playerRef.current?.seekBy(10)} showKb={showKb} />
                      </View>
                    </View>
                  </View>
                ) : null}
              </View>
              <ScrollView
                horizontal
                style={styles.episodeScroll}
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.episodeRail}
                ref={(r) => { if (r) tvScrollables.set("playerRail", { ref: r, kind: "scroll", axis: "x" }); }}
              >
                {nextEpisode ? (
                  <ActionButton label="Next episode" icon="play-forward" onPress={() => launchEpisode(nextEpisode, 0)} showKb={showKb} />
                ) : null}
                {currentGroup.map((ep, i) => <EpisodeButton key={ep.id} episode={ep} number={i + 1} index={i} selected={episode.id === ep.id} onPress={() => launchEpisode(ep, 0)} showKb={showKb} />)}
              </ScrollView>
            </View>
          ) : null}
        </View>

        {showKb ? (
          <RemoteKeyboard
            query={query}
            onChar={(c) => setQuery((prev) => prev + c)}
            onBackspace={() => setQuery((prev) => prev.slice(0, -1))}
            onClear={() => setQuery("")}
            onDone={closeKb}
            onClose={closeKb}
          />
        ) : null}
      </View>
  );
}

/* ============== search-zone & on-screen keyboard for the TV remote ============== */

const KB_ROWS = ["ABCDEFGH", "IJKLMNO", "PQRSTUV", "WXYZ012", "3456789"];

function RemoteKeyboard({ onChar, onBackspace, onClear, onDone, onClose }: {
  query?: string;
  onChar: (c: string) => void;
  onBackspace: () => void;
  onClear: () => void;
  onDone: () => void;
  onClose: () => void;
}) {
  const [focused, setFocused] = useState("");
  const firstKeyRef = useRef<any>(null);
  useEffect(() => {
    tvLater(() => { if (!tvRequestFocus(firstKeyRef) && firstKeyRef.current) firstKeyRef.current.focus?.(); });
  }, []);

  const Row = ({ chars }: { chars: string }) => (
    <View style={styles.kbRow}>
      {chars.split("").map((c, i) => (
        <TvPress
          key={c}
          focusKey={`kb:${c}`}
          showKb={false}
          autoFocus={i === 0 && chars === KB_ROWS[0]}
          innerRef={i === 0 && chars === KB_ROWS[0] ? firstKeyRef : undefined}
          onPress={() => onChar(c)}
          onFocusCb={() => setFocused(c)}
          onBlurCb={() => setFocused("")}
        >
          <View style={[styles.kbKey, focused === c && styles.kbKeyFocused]}>
            <Text style={styles.kbKeyText}>{c}</Text>
          </View>
        </TvPress>
      ))}
    </View>
  );

  return (
    <View style={styles.kbWrap} pointerEvents="box-none">
      <View style={styles.kbSheet}>
        <Text style={styles.kbTitle}>CHANNEL SEARCH</Text>
        <View style={styles.kbGrid}>
          {KB_ROWS.map((chars) => <Row key={chars} chars={chars} />)}
          <View style={styles.kbRow}>
            <TvPress focusKey="kb:Backspace" showKb={false} onPress={onBackspace} onFocusCb={() => setFocused("⌫")} onBlurCb={() => setFocused("")}>
              <View style={[styles.kbKey, styles.kbKeyWide, focused === "⌫" && styles.kbKeyFocused]}><Text style={styles.kbKeyText}>⌫</Text></View>
            </TvPress>
            <TvPress focusKey="kb:Space" showKb={false} onPress={() => onChar(" ")} onFocusCb={() => setFocused("␣")} onBlurCb={() => setFocused("")}>
              <View style={[styles.kbKey, styles.kbKeyWide2, focused === "␣" && styles.kbKeyFocused]}><Text style={styles.kbKeyText}>SPACE</Text></View>
            </TvPress>
            <TvPress focusKey="kb:Clear" showKb={false} onPress={onClear} onFocusCb={() => setFocused("CLR")} onBlurCb={() => setFocused("")}>
              <View style={[styles.kbKey, styles.kbKeyWide, focused === "CLR" && styles.kbKeyFocused]}><Text style={styles.kbKeyText}>CLEAR</Text></View>
            </TvPress>
            <TvPress focusKey="kb:Done" showKb={false} onPress={onDone} onFocusCb={() => setFocused("OK")} onBlurCb={() => setFocused("")}>
              <View style={[styles.kbKey, styles.kbKeyWide, styles.kbKeyGold, focused === "OK" && styles.kbKeyFocused]}><Text style={styles.kbKeyTextDark}>DONE</Text></View>
            </TvPress>
            <TvPress focusKey="kb:Close" showKb={false} onPress={onClose} onFocusCb={() => setFocused("X")} onBlurCb={() => setFocused("")}>
              <View style={[styles.kbKey, focused === "X" && styles.kbKeyFocused]}><Ionicons name="close" size={18} color={color.text} /></View>
            </TvPress>
          </View>
        </View>
        <Text style={styles.kbHint}>Arrow keys move · center OK types · Back closes the keyboard</Text>
      </View>
    </View>
  );
}

/* ============== reusable pressable with default focus styling ============== */

function TvPress({
  focusKey,
  onPress,
  children,
  style,
  focusedStyle,
  autoFocus = false,
  showKb = false,
  innerRef,
  scrollIds,
  onFocusCb,
  onBlurCb,
}: {
  focusKey: string;
  onPress: () => void;
  children?: React.ReactNode;
  style?: any;
  focusedStyle?: any;
  autoFocus?: boolean;
  showKb?: boolean;
  innerRef?: any;
  scrollIds?: string | string[];
  onFocusCb?: () => void;
  onBlurCb?: () => void;
}) {
  const [focused, setFocused] = useState(false);
  const ownRef = useRef<any>(null);
  return (
    <Pressable
      ref={(r: any) => {
        ownRef.current = r;
        if (innerRef) {
          if (typeof innerRef === "function") innerRef(r);
          else innerRef.current = r;
        }
      }}
      focusable
      disabled={showKb}
      {...tvFocusProps(autoFocus && !showKb)}
      onLongPress={undefined}
      onPress={onPress}
      onFocus={() => { tvLastFocusedKey = focusKey; setFocused(true); onFocusCb?.(); tvScrollIntoView(ownRef, scrollIds); }}
      onBlur={() => { setFocused(false); onBlurCb?.(); }}
      accessibilityRole="button"
      style={[typeof style === "function" ? null : style, focused ? (focusedStyle ?? styles.focusOutlineOn) : styles.focusOutline]}
    >
      {children}
    </Pressable>
  );
}

/* ============== nav/sidebar/buttons/tiles ============== */

function SettingRow({ icon, label, value, onPress, autoFocus, scrollIds }: { icon: keyof typeof Ionicons.glyphMap; label: string; value: string; onPress: () => void; autoFocus?: boolean; scrollIds?: string }) {
  const [focused, setFocused] = useState(false);
  const tv = useTvItem(`setting:${label}`, { scrollIds, onFocusCb: () => setFocused(true), onBlurCb: () => setFocused(false) });
  return (
    <Pressable
      ref={tv.ref}
      focusable
      {...tvFocusProps(!!autoFocus)}
      onFocus={tv.onFocus}
      onBlur={tv.onBlur}
      onPress={onPress}
      style={[styles.settingRow, focused && styles.focused]}
    >
      <Ionicons name={icon} size={20} color={focused ? TV_GOLD : color.muted} />
      <View style={styles.settingRowCopy}>
        <Text style={styles.settingRowLabel}>{label}</Text>
        <Text style={styles.settingRowValue}>{value}</Text>
      </View>
      <Ionicons name="chevron-forward" size={18} color={focused ? TV_GOLD : color.dim} />
    </Pressable>
  );
}

function NavButton({ label, icon, active, autoFocus, onPress, showKb }: { label: string; icon: keyof typeof Ionicons.glyphMap; active: boolean; autoFocus?: boolean; onPress: () => void; showKb?: boolean }) {
  const [focused, setFocused] = useState(false);
  const tv = useTvItem(`nav:${label}`, { onFocusCb: () => setFocused(true), onBlurCb: () => setFocused(false) });
  return (
    <Pressable
      ref={tv.ref}
      focusable
      disabled={showKb}
      {...tvFocusProps(!!autoFocus && !showKb)}
      onFocus={tv.onFocus}
      onBlur={() => tv.onBlur()}
      onPress={onPress}
      style={[styles.navButton, active && styles.navActive, focused && styles.navFocused]}
    >
      <Ionicons name={icon} size={22} color={active || focused ? TV_GOLD : color.muted} />
      <Text style={[styles.navText, (active || focused) && styles.navTextLit]}>{label}</Text>
    </Pressable>
  );
}

function PlayerMenuButton({ label, icon, onPress, preferred = false, showKb }: { label: string; icon: keyof typeof Ionicons.glyphMap; onPress: () => void; preferred?: boolean; showKb?: boolean }) {
  const [focused, setFocused] = useState(false);
  const tv = useTvItem(`player:${label}`, { onFocusCb: () => setFocused(true), onBlurCb: () => setFocused(false) });
  return (
    <Pressable
      ref={tv.ref}
      focusable
      disabled={showKb}
      {...tvFocusProps(!!preferred && !showKb)}
      onFocus={tv.onFocus}
      onBlur={() => tv.onBlur()}
      onPress={onPress}
      style={[styles.playerControl, focused && styles.focused]}
    >
      <Ionicons name={icon} size={19} color={focused ? TV_GOLD : "#FFF"} />
      <Text style={[styles.playerControlText, focused && styles.actionTextLit]}>{label}</Text>
    </Pressable>
  );
}

function ActionButton({ label, icon, primary = false, onPress, autoFocus, showKb, scrollIds = "homeScroll" }: { label: string; icon: keyof typeof Ionicons.glyphMap; primary?: boolean; onPress: () => void; autoFocus?: boolean; showKb?: boolean; scrollIds?: string | string[] }) {
  const [focused, setFocused] = useState(false);
  const iconColor: ColorValue = primary ? "#000" : color.text;
  const tv = useTvItem(`action:${label}`, { onFocusCb: () => setFocused(true), onBlurCb: () => setFocused(false), scrollIds });
  return (
    <Pressable
      ref={tv.ref}
      focusable
      disabled={showKb}
      {...tvFocusProps(!!autoFocus && !showKb)}
      onFocus={tv.onFocus}
      onBlur={() => tv.onBlur()}
      onPress={onPress}
      style={({ pressed }) => [styles.actionButton, primary && styles.actionPrimary, focused && styles.focused, pressed && styles.pressed]}
    >
      <Ionicons name={icon} size={18} color={focused && !primary ? TV_GOLD : iconColor} />
      <Text style={[styles.actionText, primary && styles.actionTextPrimary, focused && !primary && styles.actionTextLit]}>{label}</Text>
    </Pressable>
  );
}

function FilterButton({ label, active, autoFocus, onPress, showKb }: { label: string; active: boolean; autoFocus?: boolean; onPress: () => void; showKb?: boolean }) {
  const [focused, setFocused] = useState(false);
  const tv = useTvItem(`chip:${label}`, { scrollIds: "chips", onFocusCb: () => setFocused(true), onBlurCb: () => setFocused(false) });
  return (
    <Pressable
      ref={tv.ref}
      focusable
      disabled={showKb}
      {...tvFocusProps(!!autoFocus && !showKb)}
      onFocus={tv.onFocus}
      onBlur={() => tv.onBlur()}
      onPress={onPress}
      style={[styles.filter, active && styles.filterActive, focused && styles.focused]}
    >
      <Text style={[styles.filterText, active && styles.filterTextActive, focused && !active && styles.filterTextLit]}>{label}</Text>
    </Pressable>
  );
}

function EpisodeButton({ episode, number, index, selected, onPress, showKb }: { episode: Drama; number: number; index: number; selected: boolean; onPress: () => void; showKb?: boolean }) {
  const [focused, setFocused] = useState(false);
  const videoId = extractYouTubeId(episode.youtube);
  const fallbackThumb = videoId ? youtubeThumbnailUrl(videoId, "mqdefault") : "";
  const primaryThumb = episode.image || fallbackThumb;
  const [thumb, setThumb] = useState(primaryThumb);
  useEffect(() => { setThumb(primaryThumb); }, [primaryThumb, episode.id]);
  const tv = useTvItem(`ep:${episode.id}`, { scrollIds: ["playerRail"], itemIndex: index, onFocusCb: () => setFocused(true), onBlurCb: () => setFocused(false) });
  return (
    <Pressable
      ref={tv.ref}
      focusable
      disabled={showKb}
      {...tvFocusProps(index === 0 && !showKb)}
      onFocus={tv.onFocus}
      onBlur={() => tv.onBlur()}
      onPress={onPress}
      style={[styles.episodeChip, selected && styles.episodeSelected, focused && styles.focused]}
    >
      <View style={styles.episodeThumbWrap}>
        {thumb ? (
          <Image
            source={{ uri: thumb }}
            style={styles.episodeThumb}
            resizeMode="cover"
            onError={() => setThumb((prev) => (prev !== fallbackThumb && fallbackThumb ? fallbackThumb : ""))}
          />
        ) : (
          <View style={styles.episodeThumbFallback}><Ionicons name="film-outline" size={18} color={color.dim} /></View>
        )}
        <View style={styles.episodePlayMark}><Ionicons name="play" size={11} color="#fff" /></View>
      </View>
      <View style={styles.episodeInfo}>
        <Text style={[styles.episodeNumber, focused && styles.episodeNumberLit]}>Episode {episode.episode ?? number}</Text>
        <Text style={[styles.episodeTitle, focused && styles.episodeTitleLit]} numberOfLines={2}>{episode.title}</Text>
      </View>
    </Pressable>
  );
}

function Shelf({ title, subtitle, scrollId, items, cardWidth, episodeCounts, pageScrollId, onSelect, onPlay, compact = false, showKb }: {
  title: string;
  subtitle?: string;
  scrollId: string;
  items: Drama[];
  cardWidth: number;
  episodeCounts: Record<number, number>;
  pageScrollId?: string;
  onSelect: (drama: Drama) => void;
  onPlay: (drama: Drama) => void;
  compact?: boolean;
  showKb?: boolean;
}) {
  if (!items.length) return null;
  return (
    <View style={styles.shelf}>
      <View style={styles.shelfHeading}>
        <View><Text style={styles.sectionTitle}>{title}</Text>{subtitle ? <Text style={styles.shelfSubtitle}>{subtitle}</Text> : null}</View>
        <Text style={styles.shelfCount}>{items.length} TITLES</Text>
      </View>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.rail}
        ref={(r) => { if (r) tvScrollables.set(scrollId, { ref: r, kind: "scroll", axis: "x" }); }}
      >
        {items.map((drama) => (
          <PosterTile
            key={drama.id}
            drama={drama}
            width={compact ? Math.round(cardWidth * 0.8) : cardWidth}
            episodeCount={episodeCounts[drama.id] ?? 1}
            scrollIds={[scrollId, pageScrollId].filter(Boolean) as string[]}
            onPress={() => onSelect(drama)}
            onPlay={() => onPlay(drama)}
            compact={compact}
            showKb={showKb}
          />
        ))}
      </ScrollView>
    </View>
  );
}

function PosterTile({ drama, width, episodeCount, onPress, onPlay, compact = false, scrollId, scrollIds, index, autoFocus, showKb }: {
  drama: Drama;
  width: number;
  episodeCount: number;
  onPress: () => void;
  onPlay: () => void;
  compact?: boolean;
  scrollId?: string;
  scrollIds?: string[];
  index?: number;
  autoFocus?: boolean;
  showKb?: boolean;
}) {
  const [focused, setFocused] = useState(false);
  const videoId = extractYouTubeId(drama.youtube);
  const fallbackThumb = videoId ? youtubeThumbnailUrl(videoId, "mqdefault") : "";
  const primaryThumb = drama.image || fallbackThumb;
  const [thumb, setThumb] = useState(primaryThumb);
  useEffect(() => { setThumb(primaryThumb); }, [primaryThumb, drama.id]);
  const tv = useTvItem(`poster:${drama.id}`, { scrollIds: scrollIds ?? scrollId, itemIndex: index, onFocusCb: () => setFocused(true), onBlurCb: () => setFocused(false) });
  return (
    <Pressable
      ref={tv.ref}
      focusable
      disabled={showKb}
      {...tvFocusProps(!!autoFocus)}
      onFocus={tv.onFocus}
      onBlur={() => tv.onBlur()}
      onPress={onPress}
      onLongPress={onPlay}
      accessibilityRole="button"
      accessibilityLabel={displayTitle(drama)}
      style={({ pressed }) => [styles.posterTile, { width }, focused && styles.posterFocused, pressed && styles.pressed]}
    >
      <View style={[styles.posterFrame, { height: Math.round(width * 0.5625) }, !focused && styles.posterDimmed]}>
        {thumb ? <Image source={{ uri: thumb }} style={[styles.poster, focused && styles.posterLit]} resizeMode="cover" onError={() => setThumb((prev) => (prev !== fallbackThumb && fallbackThumb ? fallbackThumb : ""))} /> : <View style={styles.posterFallback}><Ionicons name="film-outline" size={30} color={focused ? TV_GOLD : color.dim} /></View>}
        <View style={styles.youtubeMark}><Ionicons name="logo-youtube" size={16} color="#FF0033" /></View>
        {episodeCount > 1 ? <View style={styles.posterBadge}><Text style={styles.badgeText}>{episodeCount} EPS</Text></View> : null}
      </View>
      <Text style={[styles.posterTitle, focused && styles.posterTitleLit]} numberOfLines={2}>{displayTitle(drama)}</Text>
      {!compact && drama.year ? <Text style={[styles.posterYear, focused && styles.posterYearLit]}>{drama.year}</Text> : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  /* source of truth for the layout stays identical to the shipped TV UI — see git. */
  screen: { flex: 1, flexDirection: "row", backgroundColor: "#050606" },
  fullscreenScreen: { flexDirection: "column", padding: 0 },
  sidebar: { width: 148, paddingTop: 22, paddingHorizontal: 10, paddingBottom: 16, borderRightWidth: 1, borderRightColor: color.line, backgroundColor: "#080A09" },
  brandMark: { flexDirection: "row", alignItems: "center", gap: 7, paddingBottom: 24, paddingHorizontal: 2 },
  brandGlyph: { width: 30, height: 30, borderRadius: 8, backgroundColor: TV_GOLD, alignItems: "center", justifyContent: "center" },
  brandPlay: { position: "absolute", right: 2, bottom: 2, width: 12, height: 12, borderRadius: 6, backgroundColor: "#fff", alignItems: "center", justifyContent: "center" },
  brandText: { color: color.text, fontFamily: font.black, fontSize: 9, letterSpacing: 0.1 },
  brandPakistan: { color: color.muted, fontFamily: font.medium },
  navItems: { gap: 5 },
  navButton: { minHeight: 44, borderRadius: 9, flexDirection: "row", alignItems: "center", gap: 9, paddingHorizontal: 10, borderWidth: 1, borderColor: "transparent" },
  navActive: { backgroundColor: "rgba(216,177,90,0.12)", borderColor: "rgba(216,177,90,0.35)" },
  navFocused: { borderColor: TV_GOLD, borderWidth: 3, backgroundColor: "rgba(216,177,90,0.24)", elevation: 7, transform: [{ scale: 1.04 }] },
  navText: { color: color.muted, fontFamily: font.medium, fontSize: 13 },
  navTextActive: { color: color.text, fontFamily: font.bold },
  navTextLit: { color: color.text, fontFamily: font.bold },
  sidebarFooter: { marginTop: "auto", paddingHorizontal: 2, gap: 5 },
  sidebarCaption: { color: TV_GOLD, fontFamily: font.bold, fontSize: 9, letterSpacing: 1.1 },
  sidebarSmall: { color: color.dim, fontFamily: font.body, fontSize: 10, lineHeight: 14 },
  offline: { color: color.muted, fontSize: 11 },
  main: { flex: 1, minWidth: 0, paddingTop: 22, paddingLeft: 22, paddingRight: TV_SAFE, paddingBottom: 14 },
  fullscreenMain: { flex: 1, minWidth: 0, padding: 0, margin: 0 },
  topline: { height: 34, flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 14 },
  pageLabel: { color: color.muted, fontFamily: font.bold, fontSize: 12, letterSpacing: 1.5 },
  toplineLeft: { flexDirection: "row", alignItems: "center", gap: 16 },
  appName: { color: "#fff", fontFamily: font.black, fontSize: 21, letterSpacing: 0.6 },
  appTag: { color: TV_GOLD, fontFamily: font.bold, fontSize: 11, letterSpacing: 1.4, paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6, borderWidth: 1, borderColor: "rgba(216,177,90,0.4)", backgroundColor: "rgba(216,177,90,0.1)" },
  topRight: { flexDirection: "row", alignItems: "center", gap: 9, marginLeft: 18 },
  countText: { color: color.dim, fontSize: 12 },
  statusDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: TV_GOLD },
  pageScroll: { flex: 1 },
  homeContent: { paddingBottom: 40, gap: 22 },
  hero: { overflow: "hidden", borderRadius: 20, backgroundColor: "#141816", justifyContent: "flex-end", borderWidth: 1, borderColor: "rgba(216,177,90,0.25)" },
  heroBackdropBlur: { ...StyleSheet.absoluteFillObject, width: "100%", height: "100%", opacity: 0.55 },
  heroImage: { ...StyleSheet.absoluteFillObject, width: "100%", height: "100%", opacity: 0.92 },
  heroScrim: { ...StyleSheet.absoluteFillObject },
  heroCopy: { padding: 36, maxWidth: 760, gap: 10 },
  eyebrow: { color: TV_GOLD, fontFamily: font.bold, fontSize: 11, letterSpacing: 1.7 },
  urduTitle: { color: "#fff", fontFamily: font.urdu, fontSize: 24, lineHeight: 42, marginTop: -5, writingDirection: "ltr", textAlign: "left", textShadowColor: "rgba(0,0,0,0.8)", textShadowRadius: 6 },
  heroTitle: { color: "#fff", fontFamily: font.black, fontSize: 52, lineHeight: 58, textShadowColor: "rgba(0,0,0,0.8)", textShadowRadius: 8 },
  heroMeta: { color: "#E7EAE7", fontFamily: font.medium, fontSize: 16, marginTop: 4 },
  heroDescription: { color: "#D3D8D4", fontFamily: font.body, fontSize: 16, lineHeight: 24, maxWidth: 640 },
  heroCarousel: { position: "absolute", right: 28, bottom: 26, flexDirection: "row", alignItems: "center", gap: 8 },
  heroNavKey: { width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(0,0,0,0.45)" },
  heroNavKeyFocused: { borderWidth: 3, borderColor: TV_GOLD, backgroundColor: "rgba(216,177,90,0.3)" },
  heroDot: { width: 10, height: 10, borderRadius: 5, backgroundColor: "rgba(255,255,255,0.42)" },
  heroDotActive: { backgroundColor: TV_GOLD, width: 26 },
  heroDotFocused: { borderWidth: 3, borderColor: "#fff", transform: [{ scale: 1.2 }] },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 12, marginTop: 10 },
  actionButton: { minHeight: 48, minWidth: 124, borderRadius: 10, paddingHorizontal: 20, gap: 9, flexDirection: "row", alignItems: "center", justifyContent: "center", backgroundColor: "#202522", borderWidth: 1, borderColor: "rgba(255,255,255,0.16)" },
  actionPrimary: { backgroundColor: "#fff", borderColor: "#fff" },
  actionText: { color: color.text, fontFamily: font.bold, fontSize: 15 },
  actionTextPrimary: { color: "#000" },
  actionTextLit: { color: TV_GOLD },
  focused: { borderColor: TV_GOLD, borderWidth: 3, backgroundColor: "rgba(216,177,90,0.18)" },
  posterFocused: { transform: [{ scale: 1.045 }], borderColor: TV_GOLD, borderWidth: 4, borderRadius: 14, backgroundColor: "#211B10", shadowColor: TV_GOLD, shadowOpacity: 0.65, shadowRadius: 12, elevation: 12, zIndex: 10 },
  posterLit: { opacity: 1 },
  posterDimmed: { opacity: 0.62 },
  pressed: { opacity: 0.78 },
  focusOutline: { borderWidth: 1, borderColor: "transparent" },
  focusOutlineOn: { borderColor: TV_GOLD },
  shelf: { gap: 12 },
  shelfHeading: { flexDirection: "row", alignItems: "flex-end", justifyContent: "space-between", paddingRight: 4 },
  sectionTitle: { color: color.text, fontFamily: font.bold, fontSize: 21 },
  shelfSubtitle: { color: color.dim, fontSize: 12, marginTop: 3 },
  shelfCount: { color: color.dim, fontFamily: font.bold, fontSize: 10, letterSpacing: 1 },
  rail: { gap: 14, paddingVertical: 8, paddingRight: 8 },
  posterTile: { borderRadius: 12, padding: 4, gap: 7, borderWidth: 2, borderColor: "transparent" },
  posterFrame: { borderRadius: 9, overflow: "hidden", backgroundColor: color.surfaceAlt },
  poster: { width: "100%", height: "100%" },
  youtubeMark: { position: "absolute", left: 8, bottom: 8, width: 28, height: 20, borderRadius: 5, backgroundColor: "rgba(0,0,0,0.78)", alignItems: "center", justifyContent: "center" },
  posterFallback: { flex: 1, alignItems: "center", justifyContent: "center" },
  posterBadge: { position: "absolute", left: 8, top: 8, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 5, backgroundColor: "rgba(0,0,0,0.82)" },
  badgeText: { color: "#fff", fontFamily: font.bold, fontSize: 10 },
  posterTitle: { color: color.text, fontFamily: font.bold, fontSize: 18, lineHeight: 23 },
  posterTitleLit: { color: "#FFF3D6" },
  posterYear: { color: color.dim, fontSize: 12 },
  posterYearLit: { color: TV_GOLD },
  emptyHero: { minHeight: 180, padding: 28, justifyContent: "center", gap: 10 },
  bodyText: { color: color.muted, fontFamily: font.body, fontSize: 14, lineHeight: 21 },
  fill: { flex: 1 },
  searchBox: { height: 56, borderRadius: 12, borderWidth: 1, borderColor: color.line, backgroundColor: "#101311", flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 16, marginBottom: 12 },
  searchZone: { flex: 1, minHeight: 44, borderRadius: 10, flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 10 },
  searchZoneText: { color: color.text, fontFamily: font.body, fontSize: 17, flex: 1 },
  searchPlaceholder: { color: color.dim },
  clearButton: { width: 38, height: 38, alignItems: "center", justifyContent: "center", borderRadius: 8 },
  chipsScroll: { flexGrow: 0, height: 58 },
  chips: { gap: 10, paddingBottom: 12, paddingTop: 4, alignItems: "center" },
  filter: { paddingHorizontal: 18, paddingVertical: 10, borderRadius: 9, backgroundColor: "#171B18", borderWidth: 1, borderColor: color.line },
  filterActive: { backgroundColor: TV_GOLD, borderColor: TV_GOLD },
  filterText: { color: color.text, fontFamily: font.medium, fontSize: 14 },
  filterTextActive: { color: "#000", fontFamily: font.bold },
  filterTextLit: { color: "#fff", fontFamily: font.bold },
  grid: { flexDirection: "row", flexWrap: "wrap", alignItems: "flex-start", gap: 14, paddingBottom: 40 },
  browseGridContent: { paddingBottom: 40, gap: 14 },
  emptyState: { width: "100%", minHeight: 280, alignItems: "center", justifyContent: "center", gap: 12 },
  infoPage: { flex: 1, alignItems: "flex-start", justifyContent: "center", gap: 16, paddingHorizontal: 28, paddingBottom: 28, maxWidth: 760 },
  infoMark: { width: 52, height: 52, borderRadius: 14, backgroundColor: TV_GOLD, alignItems: "center", justifyContent: "center" },
  infoTitle: { color: "#fff", fontFamily: font.black, fontSize: 30 },
  infoSubtitle: { color: color.muted, fontFamily: font.medium, fontSize: 16 },
  infoCard: { width: "100%", gap: 8, padding: 18, borderRadius: 12, borderWidth: 1, borderColor: color.line, backgroundColor: "#101311" },
  infoCardTitle: { color: color.text, fontFamily: font.bold, fontSize: 18 },
  settingsContent: { paddingBottom: 40, gap: 18, maxWidth: 860 },
  settingsHead: { flexDirection: "row", alignItems: "center", gap: 18, paddingBottom: 4 },
  settingRow: { minHeight: 66, flexDirection: "row", alignItems: "center", gap: 16, paddingHorizontal: 14, paddingVertical: 10, borderRadius: 10, borderWidth: 1, borderColor: "transparent" },
  settingRowCopy: { flex: 1, gap: 4 },
  settingRowLabel: { color: color.text, fontFamily: font.bold, fontSize: 17 },
  settingRowValue: { color: color.dim, fontSize: 13 },
  detailContent: { paddingBottom: 32, gap: 22 },
  detailHero: { flexDirection: "row", gap: 28, minHeight: 280, alignItems: "center" },
  detailImage: { width: 210, height: 290, borderRadius: 12, backgroundColor: color.surfaceAlt },
  detailCopy: { flex: 1, gap: 12, maxWidth: 720 },
  detailTitle: { color: "#fff", fontFamily: font.black, fontSize: 34, lineHeight: 40 },
  description: { color: color.muted, fontSize: 15, lineHeight: 23, maxWidth: 650 },
  playerPage: { flex: 1, gap: 0, backgroundColor: "#000" },
  playerTop: { flexDirection: "row", alignItems: "center", gap: 16, minHeight: 42, paddingHorizontal: 18, paddingTop: 10 },
  playerHeading: { color: color.text, fontFamily: font.bold, fontSize: 17, flex: 1 },
  playerHint: { color: color.dim, fontSize: 11 },
  playerFrame: { flex: 1, minHeight: 0, backgroundColor: "#000", borderRadius: 0, overflow: "hidden" },
  playerError: { flex: 1, alignItems: "center", justifyContent: "center", gap: 12 },
  playerOverlayControls: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, justifyContent: "space-between", padding: 12 },
  playerMenuTop: { flexDirection: "row", alignItems: "center", gap: 16, padding: 12, borderRadius: 10, backgroundColor: "rgba(0,0,0,0.72)" },
  playerBottomControls: { alignSelf: "center", width: "82%", padding: 16, gap: 12, borderRadius: 12, backgroundColor: "rgba(0,0,0,0.88)", borderWidth: 1, borderColor: "rgba(255,255,255,0.22)" },
  playerProgressRow: { flexDirection: "row", alignItems: "center", gap: 12 },
  playerProgressTrack: { flex: 1, height: 5, borderRadius: 3, backgroundColor: "rgba(255,255,255,0.35)", overflow: "hidden" },
  playerProgressFill: { height: 5, backgroundColor: "#F00", borderRadius: 3 },
  playerTime: { color: "#fff", fontFamily: font.bold, fontSize: 12, minWidth: 46, textAlign: "center" },
  playerActionsRow: { flexDirection: "row", justifyContent: "center", gap: 12 },
  playerControl: { minHeight: 42, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, paddingHorizontal: 14, borderRadius: 9, borderWidth: 1, borderColor: "rgba(255,255,255,0.35)", backgroundColor: "rgba(0,0,0,0.78)" },
  playerControlText: { color: "#fff", fontFamily: font.bold, fontSize: 12 },
  resumeCard: { flexDirection: "row", alignItems: "center", gap: 14, padding: 14, borderRadius: 12, borderWidth: 1, borderColor: "rgba(216,177,90,0.30)", backgroundColor: "#111713" },
  resumeImage: { width: 190, height: 107, borderRadius: 8, backgroundColor: "#000" },
  resumeCopy: { flex: 1, gap: 7 },
  resumeEyebrow: { color: TV_GOLD, fontFamily: font.bold, fontSize: 10, letterSpacing: 1.2 },
  resumeTitle: { color: "#fff", fontFamily: font.bold, fontSize: 17 },
  resumeTrack: { height: 5, borderRadius: 3, overflow: "hidden", backgroundColor: "rgba(255,255,255,0.22)" },
  resumeFill: { height: 5, backgroundColor: "#E11B22" },
  resumeTime: { color: color.muted, fontSize: 11 },
  episodeScroll: { flexGrow: 0, height: 96 },
  episodeRail: { gap: 10, paddingVertical: 10, paddingHorizontal: 18, alignItems: "center" },
  episodeChip: { width: 250, height: 76, flexDirection: "row", alignItems: "center", gap: 10, padding: 8, borderRadius: 9, backgroundColor: "#171B18", borderWidth: 1, borderColor: color.line },
  episodeSelected: { borderColor: TV_GOLD },
  episodeThumbWrap: { width: 116, height: 60, borderRadius: 6, overflow: "hidden", backgroundColor: color.surfaceAlt, position: "relative" },
  episodeThumb: { width: "100%", height: "100%" },
  episodeThumbFallback: { flex: 1, alignItems: "center", justifyContent: "center" },
  episodePlayMark: { position: "absolute", left: 6, bottom: 6, width: 22, height: 16, borderRadius: 4, backgroundColor: "rgba(0,0,0,0.78)", alignItems: "center", justifyContent: "center" },
  episodeInfo: { flex: 1, gap: 4 },
  episodeNumber: { color: TV_GOLD, fontFamily: font.bold, fontSize: 11 },
  episodeNumberLit: { color: "#FFD98A", fontSize: 13 },
  episodeTitle: { color: color.text, fontSize: 12, lineHeight: 16 },
  episodeTitleLit: { color: "#FFFFFF", fontFamily: font.bold },
  backButton: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8 },
  kbWrap: { position: "absolute", left: 0, right: 0, bottom: 0, top: 0, backgroundColor: "rgba(0,0,0,0.72)", alignItems: "center", justifyContent: "flex-end" },
  kbSheet: { width: "100%", maxWidth: 780, marginBottom: 24, borderRadius: 16, borderWidth: 1, borderColor: color.line, backgroundColor: "#0B0E0C", padding: 20, alignItems: "center" },
  kbTitle: { color: TV_GOLD, fontFamily: font.bold, fontSize: 11, letterSpacing: 1.6, marginBottom: 12 },
  kbGrid: { gap: 8 },
  kbRow: { flexDirection: "row", justifyContent: "center", gap: 8 },
  kbKey: { minWidth: 62, height: 56, borderRadius: 10, backgroundColor: "#171B18", borderWidth: 1, borderColor: color.line, alignItems: "center", justifyContent: "center" },
  kbKeyFocused: { borderColor: TV_GOLD, borderWidth: 3, backgroundColor: "rgba(216,177,90,0.18)", transform: [{ scale: 1.05 }] },
  kbKeyText: { color: color.text, fontFamily: font.bold, fontSize: 18 },
  kbKeyTextDark: { color: "#000", fontFamily: font.bold, fontSize: 14 },
  kbKeyWide: { minWidth: 96 },
  kbKeyWide2: { minWidth: 130 },
  kbKeyGold: { backgroundColor: TV_GOLD, borderColor: TV_GOLD },
  kbHint: { color: color.dim, fontSize: 11, marginTop: 10 },
});
