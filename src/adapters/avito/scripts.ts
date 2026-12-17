// DOM extraction scripts executed inside Zen Browser on Avito pages.
// Note: CARDS_SCRIPT explicitly waits for document.readyState === 'complete'
// matching the stable pre-04:18 baseline.

export const AVITO_CARDS_SCRIPT = String.raw`
JSON.stringify((() => {
    const pageTitleAndHeading = ((document.title || '') + ' ' + (document.querySelector('h1,h2')?.textContent || '')).trim();
    const blocked = /(?:доступ\s+ограничен|проблема\s+с\s+ip|подозрительн\p{L}*\s+активност|подтвердите,\s+что\s+вы\s+не\s+робот)/iu.test(pageTitleAndHeading);
    const cards = [...document.querySelectorAll('[data-marker="item"]')];
    const entries = [];
    const slideMarker = 'slider-image/image-';
    const isPhoto = src => {
        try {
            const candidate = new URL(src);
            return candidate.protocol === 'https:' &&
                (candidate.hostname === 'img.avito.st' || candidate.hostname.endsWith('.img.avito.st')) &&
                candidate.pathname.startsWith('/image/');
        } catch {
            return false;
        }
    };
    const isPromotedCard = card => {
        if (card.querySelector('[data-marker*="promoted"],[data-marker*="advertising"],[data-marker*="vas"]')) {
            return true;
        }
        for (const el of card.querySelectorAll('span,p,div,button')) {
            if (el.closest('[data-marker="item-title"],[data-marker="item-description"]')) continue;
            if (el.children.length === 0 && /^(?:Продвинуто|Реклама)(?:\s|$)/iu.test((el.textContent || '').trim())) {
                return true;
            }
        }
        return false;
    };
    for (const card of cards) {
        if (isPromotedCard(card)) continue;
        const heading = card.querySelector('[data-marker="item-title"]');
        const anchor = heading?.closest('a[href]') ?? heading?.querySelector('a[href]');
        if (!anchor || !heading.textContent.trim()) continue;
        const url = new URL(anchor.href);
        const id = url.pathname.match(/_(\d+)\/?$/)?.[1];
        if (url.protocol !== 'https:' ||
            !['www.avito.ru', 'avito.ru'].includes(url.hostname) || !id) continue;

        const priceMarker = card.querySelector('[data-marker="item-price"]');
        const price = card.querySelector('meta[itemprop="price"]')?.content;
        const visiblePrice = priceMarker?.textContent?.replace(/\s+/gu, ' ').trim();
        const formattedPrice = /^\d+$/.test(price ?? '') && Number(price) > 0
            ? Number(price).toLocaleString('ru-RU') + ' ₽'
            : visiblePrice || 'Цена не указана';
        const pickBestSrcset = raw => {
            if (!raw) return '';
            let bestUrl = '';
            let bestWidth = -1;
            for (const part of raw.split(',')) {
                const tokens = part.trim().split(/\s+/);
                const candidate = tokens[0];
                if (!isPhoto(candidate)) continue;
                const widthMatch = tokens[1]?.match(/^(\d+)w$/i);
                const width = widthMatch ? Number(widthMatch[1]) : 0;
                if (width >= bestWidth) {
                    bestWidth = width;
                    bestUrl = candidate;
                }
            }
            return bestUrl;
        };
        const photos = [...new Set([...card.querySelectorAll('[data-marker^="slider-image/image-https://"]')]
            .map(slide => {
                const img = slide.querySelector('img');
                const srcsetBest = img ? pickBestSrcset(img.getAttribute('srcset') || img.getAttribute('data-srcset')) : '';
                if (srcsetBest) return srcsetBest;
                const imgDirect = img ? [img.currentSrc, img.getAttribute('src'), img.getAttribute('data-src')].find(isPhoto) : '';
                if (imgDirect) return imgDirect;
                return slide.getAttribute('data-marker').slice(slideMarker.length);
            })
            .filter(isPhoto))].slice(0, 6);
        if (!photos.length) {
            const firstPhoto = [...card.querySelectorAll('img')].flatMap(img => [
                pickBestSrcset(img.getAttribute('srcset') || img.getAttribute('data-srcset')),
                img.currentSrc,
                img.getAttribute('src'),
                img.getAttribute('data-src'),
            ]).find(isPhoto);
            if (firstPhoto) photos.push(firstPhoto);
        }
        url.search = '';
        url.hash = '';
        const text = selector => card.querySelector(selector)?.textContent?.trim() ?? '';
        entries.push({
            id,
            title: heading.textContent.replace(/\s+/gu, ' ').trim().slice(0, 250),
            price: formattedPrice.slice(0, 100),
            url: url.href,
            photo_url: photos[0] ?? null,
            photo_urls: photos,
            location: text('[data-marker="item-location"] p') ||
                text('[data-marker="item-location"]') ||
                text('[data-marker="item-address"]'),
            rating: text('[data-marker="seller-rating/score"],[data-marker="seller-info/score"]'),
            reviews: text('[data-marker="seller-info/summary"]'),
            description: text('[data-marker="item-description"]'),
        });
    }

    const headings = [...document.querySelectorAll('h1,h2,h3,[data-marker*="empty"]')];
    const empty = headings.some(node =>
        /^(ничего не найдено|по вашему запросу ничего не найдено|объявлений не найдено|нет объявлений)[.!]?$/iu
            .test(node.textContent.trim()));
    return {
        blocked,
        entries,
        empty,
        loaded: document.readyState === 'complete',
        cardCount: cards.length,
    };
})())
`;

export const AVITO_DETAILS_SCRIPT = String.raw`
JSON.stringify((() => {
    const pageTitleAndHeading = ((document.title || '') + ' ' + (document.querySelector('h1,h2')?.textContent || '')).trim();
    const blocked = /(?:доступ\s+ограничен|проблема\s+с\s+ip|подозрительн\p{L}*\s+активност|подтвердите,\s+что\s+вы\s+не\s+робот)/iu.test(pageTitleAndHeading);
    const text = selector => document.querySelector(selector)?.innerText?.trim() ?? '';
    const seller = document.querySelector('[data-marker="item-view/seller-info"],[data-marker="sellerInfo"]');
    const sellerText = selector => seller?.querySelector(selector)?.innerText?.trim() ?? '';
    const params = document.querySelector('[data-marker="item-view/item-params"]');
    const view = window.__staticRouterHydrationData?.loaderData?.['catalog-or-main-or-item']?.buyerItem;
    const item = view?.item;
    const gallery = view?.galleryInfo?.media ?? view?.itemCardRedesign?.gallery?.media;
    const pickLargestMediaUrl = media => {
        if (media.urls?.['1280x960']) return media.urls['1280x960'];
        if (media.urls && typeof media.urls === 'object') {
            let bestUrl = '';
            let bestArea = -1;
            for (const [dim, url] of Object.entries(media.urls)) {
                if (typeof url !== 'string' || !url.startsWith('https://')) continue;
                const m = dim.match(/^(\d+)x(\d+)$/);
                const area = m ? Number(m[1]) * Number(m[2]) : 0;
                if (area >= bestArea) {
                    bestArea = area;
                    bestUrl = url;
                }
            }
            if (bestUrl) return bestUrl;
        }
        return media.urls?.['640x480'] || '';
    };
    let galleryPhotos = [...new Set((Array.isArray(gallery) ? gallery : [])
        .filter(media => media && !media.isVideo)
        .map(pickLargestMediaUrl)
        .filter(Boolean))].slice(0, 8);
    if (galleryPhotos.length === 0) {
        const pickImgSrc = img => {
            const srcset = img.getAttribute('srcset') || img.getAttribute('data-srcset') || '';
            let bestUrl = '';
            let bestWidth = -1;
            for (const part of srcset.split(',')) {
                const tokens = part.trim().split(/\s+/);
                const cand = tokens[0];
                if (!cand || (!cand.startsWith('https://img.avito.st/') && !cand.includes('.img.avito.st/'))) continue;
                const w = Number(tokens[1]?.match(/^(\d+)w$/i)?.[1] ?? 0);
                if (w >= bestWidth) {
                    bestWidth = w;
                    bestUrl = cand;
                }
            }
            if (bestUrl) return bestUrl;
            for (const direct of [img.currentSrc, img.getAttribute('src'), img.getAttribute('data-src')]) {
                if (direct && /^https:\/\/([^/]*\.)?img\.avito\.st\/image\//i.test(direct)) return direct;
            }
            return '';
        };
        galleryPhotos = [...new Set([...document.querySelectorAll('[data-marker="image-frame/image-wrapper"] img, [data-marker="gallery-img"] img, [data-marker*="image-preview"] img')]
            .map(pickImgSrc)
            .filter(Boolean))].slice(0, 8);
    }
    const paramRows = [...(params?.querySelectorAll('li') ?? [])]
        .map(row => row.textContent?.replace(/\s+/gu, ' ').trim() ?? '')
        .filter(Boolean);
    const paramItems = view?.paramsBlock?.items ?? view?.paramsDto?.items ?? [];
    const lookupParam = key => {
        for (const row of paramRows) {
            const m = row.match(new RegExp('^' + key + '\\s*:\\s*(.+)$', 'iu'));
            if (m?.[1]?.trim()) return m[1].trim();
        }
        const fromHydration = paramItems.find(row => row?.title?.trim().toLowerCase() === key.toLowerCase())?.description;
        return typeof fromHydration === 'string' ? fromHydration.trim() : '';
    };
    const baseCondition = (() => {
        const direct = lookupParam('Состояние');
        if (direct) return direct;
        for (const row of paramRows) {
            if (/^Состояние\s+аккумулятора\b/iu.test(row)) continue;
            const concatenated = row.match(/^Состояние([А-ЯЁA-Z].*)$/u);
            if (concatenated?.[1]?.trim()) return concatenated[1].trim();
        }
        return '';
    })();
    const extraConditionParts = [];
    if (baseCondition) {
        extraConditionParts.push(baseCondition);
        for (const [label, key] of [['Экран', 'Экран'], ['Корпус', 'Корпус']]) {
            const val = lookupParam(key);
            if (val) extraConditionParts.push(label + ': ' + val);
        }
    }
    const condition = extraConditionParts.join(' · ').slice(0, 140);
    const closedCount = view?.publicProfile?.closedItemsCount;
    const completedForms = {one: 'завершённое объявление', few: 'завершённых объявления', many: 'завершённых объявлений', other: 'завершённых объявлений'};
    const completed = seller?.innerText.match(/\b\d[\d \u00a0\u202f]*\s+(?:заверш[её]нн\p{L}*|проданн\p{L}*)\s+объявлени\p{L}*/iu)?.[0] ||
        (Number.isInteger(closedCount) && closedCount >= 0
            ? closedCount + ' ' + completedForms[new Intl.PluralRules('ru').select(closedCount)]
            : '');
    const score = view?.rating?.scoreFloat;
    const reviewCount = view?.rating?.activeReviewsCount;
    const forms = {one: 'отзыв', few: 'отзыва', many: 'отзывов', other: 'отзывов'};
    const sellerName = [
        sellerText('[data-marker="seller-info/name"]'),
        sellerText('[data-marker="seller-info/link"]'),
        sellerText('[data-marker="seller-link/link"]'),
        view?.seller?.name,
        item?.seller?.name,
    ].find(name => typeof name === 'string' && name.trim() &&
        !/^(?:пользователь|продавец|частное лицо)$/iu.test(name.trim()));
    const hasTitle = Boolean(text('[data-marker="item-view/title-info"]') || text('h1'));
    return {
        id: location.pathname.match(/_(\d+)\/?$/)?.[1],
        blocked,
        ready: !blocked && ((Boolean(item) && hasTitle) || (hasTitle && document.readyState === 'complete')),
        structured: Boolean(item),
        condition,
        seller: sellerName?.trim() ?? '',
        rating: seller?.querySelector('meta[itemprop="ratingValue"]')?.content?.replace('.', ',') ||
            (typeof score === 'number' && score > 0 ? score.toFixed(1).replace('.', ',') : ''),
        reviews: sellerText('[data-marker="seller-info/summary"]') ||
            sellerText('[data-marker="rating-caption/rating"]') ||
            (Number.isInteger(reviewCount) ? reviewCount + ' ' + forms[new Intl.PluralRules('ru').select(reviewCount)] : ''),
        location: item?.location?.name || text('[itemprop="addressLocality"]'),
        description: (typeof item?.description === 'string' ? item.description.trim() : '') ||
            text('[data-marker="item-view/item-description"]'),
        completed,
        gallery_photos: galleryPhotos,
    };
})())
`;

export const AVITO_SEARCH_META_SCRIPT = String.raw`
JSON.stringify((() => {
    const locEl = document.querySelector('[data-marker="search-form/change-location"]');
    const location = (locEl?.innerText || locEl?.textContent || '').replace(/\s+/gu, ' ').trim();
    const crumbsRaw = [...document.querySelectorAll('[data-marker="breadcrumbs"] a, [data-marker="breadcrumbs"] span')]
        .map(el => (el.textContent || '').replace(/\s+/gu, ' ').trim())
        .filter(text => text && text !== 'Главная');
    const crumbs = [];
    for (const part of crumbsRaw) {
        if (crumbs[crumbs.length - 1] !== part) crumbs.push(part);
    }
    const countText = document.querySelector('[data-marker="page-title/count"]')?.textContent ?? '';
    const countDigits = countText.replace(/[^\d]/g, '');
    const totalCount = countDigits ? Number(countDigits) : null;
    const h1 = (document.querySelector('h1')?.innerText || '').replace(/\s+/gu, ' ').trim();
    const sortTitle = (document.querySelector('[data-marker="sort/title"]')?.textContent || '')
        .replace(/\s+/gu, ' ').trim();
    return {
        location,
        breadcrumbs: crumbs.join(' › '),
        lastCrumb: crumbs[crumbs.length - 1] || '',
        totalCount: Number.isFinite(totalCount) ? totalCount : null,
        h1,
        sortTitle,
    };
})())
`;
