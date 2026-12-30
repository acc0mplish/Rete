import { strict as assert } from "node:assert";
import { test } from "node:test";

import { portalLink, readPortalHandoff } from "../src/lib/portalHandoff.ts";

const TOPICS = ["apple", "banana", "peach", "grape", "pineapple"] as const;
const LANGS = ["ko", "en"] as const;
const TARGETS = ["support", "customer"] as const;

function hashOf(link: string): string {
  const hashIndex = link.indexOf("#");
  assert.ok(hashIndex > 0, `expected a path and hash in ${link}`);
  assert.equal(
    link.indexOf("#", hashIndex + 1),
    -1,
    `expected a single hash marker in ${link}`,
  );
  return link.slice(hashIndex);
}

test("portalLink builds the documented customer handoff link", () => {
  assert.equal(
    portalLink("customer", "apple", "ko"),
    "../customer/#topic=apple&lang=ko",
  );

  for (const topic of TOPICS) {
    for (const lang of LANGS) {
      assert.equal(
        portalLink("customer", topic, lang),
        `../customer/#topic=${topic}&lang=${lang}`,
      );
    }
  }
});

test("portalLink and readPortalHandoff roundtrip every supported handoff", () => {
  for (const target of TARGETS) {
    for (const topic of TOPICS) {
      for (const lang of LANGS) {
        const link = portalLink(target, topic, lang);
        const hash = hashOf(link);
        assert.equal(hash, `#topic=${topic}&lang=${lang}`);
        assert.deepEqual(readPortalHandoff(hash), { topic, lang });
      }
    }
  }
});

test("readPortalHandoff rejects reordered keys", () => {
  for (const topic of TOPICS) {
    for (const lang of LANGS) {
      const fragment = `#lang=${lang}&topic=${topic}`;
      assert.equal(readPortalHandoff(fragment), null, fragment);
    }
  }
});

test("readPortalHandoff rejects duplicate keys", () => {
  const fragments = [
    "#topic=apple&topic=banana&lang=ko",
    "#topic=apple&lang=ko&lang=en",
    "#topic=apple&topic=apple&lang=ko",
    "#lang=ko&topic=apple&lang=ko",
    "#topic=apple&topic=banana&topic=peach&lang=ko",
  ];

  for (const fragment of fragments) {
    assert.equal(readPortalHandoff(fragment), null, fragment);
  }
});

test("readPortalHandoff rejects unknown fields", () => {
  const fragments = [
    "#topic=apple&lang=ko&extra=1",
    "#extra=1&topic=apple&lang=ko",
    "#topic=apple&extra=1&lang=ko",
    "#topic=apple&lang=ko&target=support",
    "#topic=apple&lang=ko&utm_source=mail",
    "#topic=apple&lang=ko&language=ko",
  ];

  for (const fragment of fragments) {
    assert.equal(readPortalHandoff(fragment), null, fragment);
  }
});

test("readPortalHandoff rejects fragments carrying secrets", () => {
  const fragments = [
    "#topic=apple&lang=ko&token=s3cr3t",
    "#topic=apple&lang=ko&secret=s3cr3t",
    "#topic=apple&lang=ko&access_token=s3cr3t",
    "#topic=apple&lang=ko&password=s3cr3t",
    "#topic=apple&lang=ko&session=s3cr3t",
    "#topic=apple&lang=ko&email=user%40example.test",
    "#topic=apple&lang=ko&apiKey=s3cr3t",
    "#%74oken=s3cr3t&topic=apple&lang=ko",
    "#topic=s3cr3t&lang=ko",
    "#topic=apple&lang=s3cr3t",
  ];

  for (const fragment of fragments) {
    assert.equal(readPortalHandoff(fragment), null, fragment);
  }
});

test("readPortalHandoff rejects missing or unsupported values", () => {
  const fragments = [
    "",
    "#",
    "#section",
    "#topic=apple",
    "#lang=ko",
    "#topic=&lang=ko",
    "#topic=apple&lang=",
    "#topic=orange&lang=ko",
    "#topic=apple&lang=fr",
    "#topic=apple&lang=ko/",
    "#topic=apple&lang=ko%20en",
  ];

  for (const fragment of fragments) {
    assert.equal(readPortalHandoff(fragment), null, fragment);
  }
});

test("readPortalHandoff rejects fragment marker variants", () => {
  assert.deepEqual(readPortalHandoff("#topic=apple&lang=ko"), {
    topic: "apple",
    lang: "ko",
  });

  const fragments = [
    "topic=apple&lang=ko",
    "#topic=apple&lang=ko#section",
    "##topic=apple&lang=ko",
  ];

  for (const fragment of fragments) {
    assert.equal(readPortalHandoff(fragment), null, fragment);
  }
});

test("readPortalHandoff rejects whitespace variants", () => {
  const fragments = [
    "  #topic=apple&lang=ko  ",
    "# topic=apple&lang=ko",
    "#topic = apple &lang = ko",
    "#topic=apple&lang=ko ",
    "#topic=apple&lang=ko%20",
    "\t#lang=ko&topic=pineapple\n",
    "#topic=banana&lang=en%09",
    "   ",
    "#   ",
    "# \t\n ",
  ];

  for (const fragment of fragments) {
    assert.equal(readPortalHandoff(fragment), null, JSON.stringify(fragment));
  }
});

test("readPortalHandoff rejects mixed-case values", () => {
  const fragments = [
    "#topic=APPLE&lang=KO",
    "#topic=Apple&lang=Ko",
    "#TOPIC=apple&LANG=ko",
    "#Lang=ko&Topic=pineapple",
    "#topic=Banana&lang=EN",
    "#topic=APPLES&lang=ko",
    "#topic=APPLE&lang=FR",
  ];

  for (const fragment of fragments) {
    assert.equal(readPortalHandoff(fragment), null, fragment);
  }
});

test("readPortalHandoff rejects escaped values", () => {
  const fragments = [
    "#topic=%61pple&lang=ko",
    "#lang=%6b%6f&topic=%70ineapple",
    "#topic=peach&lang=%65n",
    "#topic=%67rape&lang=%6B%6F",
    "#lang=ko&topic=%61pple",
    "#%74opic=apple&lang=ko",
    "#topic=apple%26lang%3Dko&lang=ko",
    "#topic=apple%23secret&lang=ko",
    "#topic=apple&lang=ko%26secret%3D1",
    "#topic=apple%ZZ&lang=ko",
    "#topic=%E0%A4%A&lang=ko",
    "#topic=%&lang=ko",
  ];

  for (const fragment of fragments) {
    assert.equal(readPortalHandoff(fragment), null, fragment);
  }
});
