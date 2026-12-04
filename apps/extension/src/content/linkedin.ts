import { findContactInfoOverlay, overlayPathId, parseContactInfo } from '../extract/contactInfo';
import {
  extractLinkedinProfile,
  findLinkedinNameAnchor,
  isProfilePath,
  profileIdKey,
  type RememberedContactInfo,
} from '../extract/linkedin';
import { compact } from '../extract/common';
import { startChip } from './chip';

// The contact info overlay is a modal dialog, so the capture button is inert while it is open. The poll keeps
// the last open overlay's read here, in memory only, for a capture clicked after it closes on the same profile.
let remembered: RememberedContactInfo | null = null;

startChip({
  source: 'linkedin',
  findAnchor: (doc) => findLinkedinNameAnchor(doc, new URL(location.href)),
  profileKey: (url) => isProfilePath(url.pathname),
  onTick: (doc, url) => {
    const id = overlayPathId(url.pathname);
    if (id !== null) {
      // Another profile's overlay path drops the memory even before its container renders.
      if (remembered && remembered.id !== id) remembered = null;
      // Both open signals: the overlay address and a visible container. The read is the capture's own parser.
      if (findContactInfoOverlay(doc)) remembered = { id, info: parseContactInfo(doc, url) };
      return;
    }
    // Any other profile, or a page off profiles, drops the memory. Other pages of the same profile keep it.
    if (remembered && profileIdKey(url.pathname) !== remembered.id) remembered = null;
  },
  onTeardown: () => {
    remembered = null;
  },
  build: (doc, url) => {
    const profile = extractLinkedinProfile(doc, url, { remembered });
    return compact({
      source: 'linkedin' as const,
      url: url.origin + url.pathname,
      name: profile.name,
      headline: profile.headline,
      company: profile.company,
      location: profile.location,
      email: profile.email,
      phone: profile.phone,
      website: profile.website,
      birthday: profile.birthday,
    });
  },
});
