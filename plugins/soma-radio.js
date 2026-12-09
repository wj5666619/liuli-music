/* ============================================================
 * 琉璃音乐 · SomaFM 电台全集
 * ------------------------------------------------------------
 * 51 个公开频道，直接连 ice1.somafm.com 的 128k MP3 流：
 *   - 不需要 API Key，不经过本项目服务器
 *   - 版权归各频道 / 原艺人，本项目只提供电台入口
 *   - 频道表由 somafm.com/channels.json 生成，标题与封面来自官方
 * ============================================================ */

liuli.meta({
  name: 'SomaFM 全集',
  version: '1.0',
  author: '琉璃音乐',
  desc: 'SomaFM 51 个公开频道 · 氛围 / 电子 / 独立 / 爵士 / 金属'
});

const CHANNELS = [
  {
    "id": "beatblender",
    "title": "Beat Blender",
    "genre": "electronic",
    "desc": "A late night blend of deep-house and downtempo chill.",
    "cover": "https://api.somafm.com/logos/256/beatblender256.png?v=1299122861",
    "url": "https://ice1.somafm.com/beatblender-128-mp3"
  },
  {
    "id": "brfm",
    "title": "Black Rock FM",
    "genre": "eclectic",
    "desc": "From the Black Rock Desert playa to the world, year round!",
    "cover": "https://api.somafm.com/logos/256/brfm256.jpg?v=1342301643",
    "url": "https://ice1.somafm.com/brfm-128-mp3"
  },
  {
    "id": "bootliquor",
    "title": "Boot Liquor",
    "genre": "americana",
    "desc": "Americana Roots music for Cowhands, Cowpokes and Cowtippers",
    "cover": "https://api.somafm.com/logos/256/bootliquor256.png?v=1299122827",
    "url": "https://ice1.somafm.com/bootliquor-128-mp3"
  },
  {
    "id": "bossa",
    "title": "Bossa Beyond",
    "genre": "bossanova|world",
    "desc": "Silky-smooth, laid-back Brazilian-style rhythms of Bossa Nova, Samba and beyond",
    "cover": "https://api.somafm.com/logos/256/bossa256.jpg?v=1781039370",
    "url": "https://ice1.somafm.com/bossa-128-mp3"
  },
  {
    "id": "chillits",
    "title": "Chillits Radio",
    "genre": "chill|live",
    "desc": "Celebrating 25 years of music, chilling and camping",
    "cover": "https://api.somafm.com/logos/256/chillits256.png?v=1772560615",
    "url": "https://ice1.somafm.com/chillits-128-mp3"
  },
  {
    "id": "christmas",
    "title": "Christmas Lounge",
    "genre": "holiday",
    "desc": "Chilled holiday grooves and classic winter lounge tracks. (Kid and Parent safe!)",
    "cover": "https://api.somafm.com/logos/256/christmas256.png?v=1342304089",
    "url": "https://ice1.somafm.com/christmas-128-mp3"
  },
  {
    "id": "xmasrocks",
    "title": "Christmas Rocks!",
    "genre": "holiday",
    "desc": "Have your self an indie/alternative holiday season!",
    "cover": "https://api.somafm.com/logos/256/xmasrocks256.png?v=1351794707",
    "url": "https://ice1.somafm.com/xmasrocks-128-mp3"
  },
  {
    "id": "cliqhop",
    "title": "cliqhop idm",
    "genre": "electronic",
    "desc": "Blips'n'beeps backed mostly w/beats. Intelligent Dance Music.",
    "cover": "https://api.somafm.com/logos/256/cliqhop256.png?v=1491429881",
    "url": "https://ice1.somafm.com/cliqhop-128-mp3"
  },
  {
    "id": "covers",
    "title": "Covers",
    "genre": "eclectic",
    "desc": "Just covers. Songs you know by artists you don't. We've got you covered.",
    "cover": "https://api.somafm.com/logos/256/covers256.png?v=1299185814",
    "url": "https://ice1.somafm.com/covers-128-mp3"
  },
  {
    "id": "darkzone",
    "title": "The Dark Zone",
    "genre": "ambient",
    "desc": "The darker side of deep ambient. Music for staring into the Abyss.",
    "cover": "https://api.somafm.com/logos/256/darkzone256.jpg?v=1674958814",
    "url": "https://ice1.somafm.com/darkzone-128-mp3"
  },
  {
    "id": "deepspaceone",
    "title": "Deep Space One",
    "genre": "ambient",
    "desc": "Deep ambient electronic, experimental and space music. For inner and outer space exploration.",
    "cover": "https://api.somafm.com/logos/256/deepspaceone256.png?v=1378071300",
    "url": "https://ice1.somafm.com/deepspaceone-128-mp3"
  },
  {
    "id": "defcon",
    "title": "DEF CON Radio",
    "genre": "electronic|specials",
    "desc": "Music for Hacking. The DEF CON Year-Round Channel.",
    "cover": "https://api.somafm.com/logos/256/defcon256.png?v=1781243225",
    "url": "https://ice1.somafm.com/defcon-128-mp3"
  },
  {
    "id": "deptstore",
    "title": "Department Store Christmas",
    "genre": "holiday",
    "desc": "Holiday Elevator Music from a more innocent time.",
    "cover": "https://api.somafm.com/logos/256/deptstore256.png?v=1576736359",
    "url": "https://ice1.somafm.com/deptstore-128-mp3"
  },
  {
    "id": "digitalis",
    "title": "Digitalis",
    "genre": "electronic|alternative",
    "desc": "Digitally affected analog rock to calm the agitated heart.",
    "cover": "https://api.somafm.com/logos/256/digitalis256.png?v=1299123280",
    "url": "https://ice1.somafm.com/digitalis-128-mp3"
  },
  {
    "id": "doomed",
    "title": "Doomed",
    "genre": "ambient|industrial",
    "desc": "Where every day is Halloween: Dark industrial/ambient music for tortured souls.",
    "cover": "https://api.somafm.com/logos/256/doomed256.png?v=1299123314",
    "url": "https://ice1.somafm.com/doomed-128-mp3"
  },
  {
    "id": "dronezone",
    "title": "Drone Zone",
    "genre": "ambient",
    "desc": "Served best chilled, safe with most medications. Atmospheric textures with minimal beats.",
    "cover": "https://api.somafm.com/logos/256/dronezone256.png?v=1299123385",
    "url": "https://ice1.somafm.com/dronezone-128-mp3"
  },
  {
    "id": "dz2",
    "title": "Drone Zone 2",
    "genre": "ambient",
    "desc": "A more eclectic alternative mix of atmospheric textures with minimal beats.",
    "cover": "https://api.somafm.com/logos/256/dz2256.png?v=1776988036",
    "url": "https://ice1.somafm.com/dz2-128-mp3"
  },
  {
    "id": "dubstep",
    "title": "Dub Step Beyond",
    "genre": "electronic",
    "desc": "Dubstep, Dub and Deep Bass. May damage speakers at high volume.",
    "cover": "https://api.somafm.com/logos/256/dubstep256.png?v=1338924204",
    "url": "https://ice1.somafm.com/dubstep-128-mp3"
  },
  {
    "id": "fluid",
    "title": "Fluid",
    "genre": "electronic|hiphop",
    "desc": "Drown in the electronic sound of instrumental hiphop, future soul and liquid trap.",
    "cover": "https://api.somafm.com/logos/256/fluid256.jpg?v=1436822911",
    "url": "https://ice1.somafm.com/fluid-128-mp3"
  },
  {
    "id": "folkfwd",
    "title": "Folk Forward",
    "genre": "folk|alternative",
    "desc": "Indie Folk, Alt-folk and the occasional folk classics.",
    "cover": "https://api.somafm.com/logos/256/folkfwd256.png?v=1358300374",
    "url": "https://ice1.somafm.com/folkfwd-128-mp3"
  },
  {
    "id": "groovesalad",
    "title": "Groove Salad",
    "genre": "ambient|electronic",
    "desc": "A nicely chilled plate of ambient/downtempo beats and grooves.",
    "cover": "https://api.somafm.com/logos/256/groovesalad256.png?v=1780812670",
    "url": "https://ice1.somafm.com/groovesalad-128-mp3"
  },
  {
    "id": "groovesalad2",
    "title": "Groove Salad 2",
    "genre": "ambient|electronic",
    "desc": "A different mix of nicely chilled ambient/downtempo beats and grooves.",
    "cover": "https://api.somafm.com/logos/256/groovesalad2256.png?v=1779933335",
    "url": "https://ice1.somafm.com/groovesalad2-128-mp3"
  },
  {
    "id": "gsclassic",
    "title": "Groove Salad Classic",
    "genre": "ambient|electronic",
    "desc": "The classic (early 2000s) version of a nicely chilled plate of ambient/downtempo beats and grooves.",
    "cover": "https://api.somafm.com/logos/256/gsclassic256.jpg?v=1747344773",
    "url": "https://ice1.somafm.com/gsclassic-128-mp3"
  },
  {
    "id": "reggae",
    "title": "Heavyweight Reggae",
    "genre": "reggae",
    "desc": "Reggae, Ska, Rocksteady classic and deep tracks.",
    "cover": "https://api.somafm.com/logos/256/reggae256.png?v=1579290261",
    "url": "https://ice1.somafm.com/reggae-128-mp3"
  },
  {
    "id": "illstreet",
    "title": "Illinois Street Lounge",
    "genre": "lounge",
    "desc": "Classic bachelor pad, playful exotica and vintage music of tomorrow.",
    "cover": "https://api.somafm.com/logos/256/illstreet256.jpg?v=1747344745",
    "url": "https://ice1.somafm.com/illstreet-128-mp3"
  },
  {
    "id": "insound",
    "title": "The In-Sound",
    "genre": "oldies",
    "desc": "60s/70s Hipster Euro Pop where psychedelic melodies meets groovy vibes.",
    "cover": "https://api.somafm.com/logos/256/insound256.jpg?v=1781039370",
    "url": "https://ice1.somafm.com/insound-128-mp3"
  },
  {
    "id": "indiepop",
    "title": "Indie Pop Rocks!",
    "genre": "alternative|rock",
    "desc": "New and classic favorite indie pop tracks.",
    "cover": "https://api.somafm.com/logos/256/indiepop256.png?v=1299188003",
    "url": "https://ice1.somafm.com/indiepop-128-mp3"
  },
  {
    "id": "jollysoul",
    "title": "Jolly Ol' Soul",
    "genre": "holiday",
    "desc": "Where we cut right to the soul of the season.",
    "cover": "https://api.somafm.com/logos/256/jollysoul256.png?v=1417386956",
    "url": "https://ice1.somafm.com/jollysoul-128-mp3"
  },
  {
    "id": "seventies",
    "title": "Left Coast 70s",
    "genre": "70s|rock",
    "desc": "Mellow album rock from the Seventies. Yacht not required.",
    "cover": "https://api.somafm.com/logos/256/seventies256.jpg?v=1435992064",
    "url": "https://ice1.somafm.com/seventies-128-mp3"
  },
  {
    "id": "lush",
    "title": "Lush",
    "genre": "electronic",
    "desc": "Sensuous and mellow female vocals, many with an electronic influence.",
    "cover": "https://api.somafm.com/logos/256/lush256.png?v=1439940390",
    "url": "https://ice1.somafm.com/lush-128-mp3"
  },
  {
    "id": "metal",
    "title": "Metal Detector",
    "genre": "metal",
    "desc": "From black to doom, prog to sludge, thrash to post, stoner to crossover, punk to industrial.",
    "cover": "https://api.somafm.com/logos/256/metal256.png?v=1438371170",
    "url": "https://ice1.somafm.com/metal-128-mp3"
  },
  {
    "id": "missioncontrol",
    "title": "Mission Control",
    "genre": "ambient|electronic",
    "desc": "Celebrating NASA and Space Explorers everywhere.",
    "cover": "https://api.somafm.com/logos/256/missioncontrol256.png?v=1342304313",
    "url": "https://ice1.somafm.com/missioncontrol-128-mp3"
  },
  {
    "id": "n5md",
    "title": "n5MD Radio",
    "genre": "specials",
    "desc": "Emotional Experiments in Music: Ambient, modern composition, post-rock, & experimental electronic music",
    "cover": "https://api.somafm.com/logos/256/n5md256.png?v=1605058454",
    "url": "https://ice1.somafm.com/n5md-128-mp3"
  },
  {
    "id": "poptron",
    "title": "PopTron",
    "genre": "alternative",
    "desc": "Electropop and indie dance rock with sparkle and pop.",
    "cover": "https://api.somafm.com/logos/256/poptron256.png?v=1299124081",
    "url": "https://ice1.somafm.com/poptron-128-mp3"
  },
  {
    "id": "secretagent",
    "title": "Secret Agent",
    "genre": "lounge",
    "desc": "The soundtrack for your stylish, mysterious, dangerous life. For Spies and PIs too!",
    "cover": "https://api.somafm.com/logos/256/secretagent256.png?v=1299123636",
    "url": "https://ice1.somafm.com/secretagent-128-mp3"
  },
  {
    "id": "7soul",
    "title": "Seven Inch Soul",
    "genre": "oldies",
    "desc": "Vintage soul tracks from the original 45 RPM vinyl.",
    "cover": "https://api.somafm.com/logos/256/7soul256.png?v=1396144572",
    "url": "https://ice1.somafm.com/7soul-128-mp3"
  },
  {
    "id": "sf1033",
    "title": "SF 10-33",
    "genre": "ambient|news",
    "desc": "Ambient music mixed with the sounds of San Francisco public safety radio traffic.",
    "cover": "https://api.somafm.com/logos/256/sf1033256.png?v=1335919756",
    "url": "https://ice1.somafm.com/sf1033-128-mp3"
  },
  {
    "id": "sfinsf",
    "title": "SF in SF",
    "genre": "spoken",
    "desc": "Author readings and discussions from the science fiction, fantasy, horror, and genre literary fields.",
    "cover": "https://api.somafm.com/logos/256/sfinsf256.jpg?v=1674967917",
    "url": "https://ice1.somafm.com/sfinsf-128-mp3"
  },
  {
    "id": "scanner",
    "title": "SF Police Scanner",
    "genre": "live|news",
    "desc": "San Francisco Public Safety Scanner Feed",
    "cover": "https://api.somafm.com/logos/256/scanner256.png?v=1674935912",
    "url": "https://ice1.somafm.com/scanner-128-mp3"
  },
  {
    "id": "live",
    "title": "SomaFM Live",
    "genre": "live|specials",
    "desc": "Special Live Events and rebroadcasts of past live events",
    "cover": "https://api.somafm.com/logos/256/live256.png?v=1782343535",
    "url": "https://ice1.somafm.com/live-128-mp3"
  },
  {
    "id": "specials",
    "title": "SomaFM Specials",
    "genre": "specials",
    "desc": "Now featuring Afternoon Jazz, Wavepool, DubX, The Surf Report & More!",
    "cover": "https://api.somafm.com/logos/256/specials256.png?v=1674947103",
    "url": "https://ice1.somafm.com/specials-128-mp3"
  },
  {
    "id": "sonicuniverse",
    "title": "Sonic Universe",
    "genre": "jazz",
    "desc": "Transcending the world of jazz with eclectic, avant-garde takes on tradition.",
    "cover": "https://api.somafm.com/logos/256/sonicuniverse256.png?v=1299123729",
    "url": "https://ice1.somafm.com/sonicuniverse-128-mp3"
  },
  {
    "id": "spacestation",
    "title": "Space Station Soma",
    "genre": "electronic",
    "desc": "Tune in, turn on, space out. Spaced-out ambient and mid-tempo electronica.",
    "cover": "https://api.somafm.com/logos/256/spacestation256.png?v=1299123676",
    "url": "https://ice1.somafm.com/spacestation-128-mp3"
  },
  {
    "id": "suburbsofgoa",
    "title": "Suburbs of Goa",
    "genre": "world",
    "desc": "Desi-influenced Asian world beats and beyond.",
    "cover": "https://api.somafm.com/logos/256/suburbsofgoa256.png?v=1342303770",
    "url": "https://ice1.somafm.com/suburbsofgoa-128-mp3"
  },
  {
    "id": "synphaera",
    "title": "Synphaera Radio",
    "genre": "ambient|electronic",
    "desc": "Featuring the music from an independent record label focused on modern electronic ambient and space music.",
    "cover": "https://api.somafm.com/logos/256/synphaera256.jpg?v=1611903685",
    "url": "https://ice1.somafm.com/synphaera-128-mp3"
  },
  {
    "id": "thistle",
    "title": "ThistleRadio",
    "genre": "celtic|world",
    "desc": "Exploring music from Celtic roots and branches",
    "cover": "https://api.somafm.com/logos/256/thistle256.jpg?v=1433008752",
    "url": "https://ice1.somafm.com/thistle-128-mp3"
  },
  {
    "id": "tikitime",
    "title": "Tiki Time",
    "genre": "tiki|world",
    "desc": "Classic Tiki music and Vintage island rhythms to sip cocktails by.",
    "cover": "https://api.somafm.com/logos/256/tikitime256.jpg?v=1695348830",
    "url": "https://ice1.somafm.com/tikitime-128-mp3"
  },
  {
    "id": "thetrip",
    "title": "The Trip",
    "genre": "electronic",
    "desc": "Progressive house / trance. Tip top tunes.",
    "cover": "https://api.somafm.com/logos/256/thetrip256.jpg?v=1447535313",
    "url": "https://ice1.somafm.com/thetrip-128-mp3"
  },
  {
    "id": "u80s",
    "title": "Underground 80s",
    "genre": "alternative|electronic",
    "desc": "Early 80s UK Synthpop and a bit of New Wave.",
    "cover": "https://api.somafm.com/logos/256/u80s256.png?v=1418528434",
    "url": "https://ice1.somafm.com/u80s-128-mp3"
  },
  {
    "id": "vaporwaves",
    "title": "Vaporwaves",
    "genre": "electronic",
    "desc": "All Vaporwave. All the time.",
    "cover": "https://api.somafm.com/logos/256/vaporwaves256.png?v=1601767702",
    "url": "https://ice1.somafm.com/vaporwaves-128-mp3"
  },
  {
    "id": "xmasinfrisko",
    "title": "Xmas in Frisko",
    "genre": "holiday",
    "desc": "SomaFM's wacky and eclectic holiday mix. Not for the easily offended.",
    "cover": "https://api.somafm.com/logos/256/xmasinfrisko256.jpg?v=1444422142",
    "url": "https://ice1.somafm.com/xmasinfrisko-128-mp3"
  }
];

function somaItem(c) {
  return {
    id: 'soma-' + c.id,
    title: c.title,
    artist: 'SomaFM · ' + c.genre,
    album: c.desc || 'SomaFM 公开电台',
    duration: 0,
    format: 'MP3 流（128k）',
    url: c.url,
    cover: c.cover,
    license: '公开电台 · 版权归原频道',
    pageUrl: 'https://somafm.com/' + c.id + '/'
  };
}

liuli.registerSource({
  id: 'soma-all',
  name: 'SomaFM 全集',
  desc: 'SomaFM 51 个公开频道 · 无需 Key · 可搜索频道名 / 风格',
  _cache: null,

  async list() {
    if (this._cache) return this._cache;
    this._cache = CHANNELS.map(somaItem);
    return this._cache;
  },

  async search(q) {
    const key = String(q || '').trim().toLowerCase();
    const all = await this.list();
    if (!key) return all;
    return all.filter(t => (t.title + ' ' + t.artist + ' ' + t.album).toLowerCase().includes(key));
  }
});

