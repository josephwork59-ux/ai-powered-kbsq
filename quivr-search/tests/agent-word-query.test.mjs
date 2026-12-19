// Owner of what the turn's keyword search is sent: the question's telling words, and sizes as documents spell them.
import assert from "node:assert/strict";
import test from "node:test";
import { wordQuery } from "../agent/word-query.ts";

for (const [question, words] of [
  ["How much does a port at North Tower cost per month for 12 months?", "port North Tower cost month 12 months"],
  ["Combien coûte l’accès à la tour Nord pour 12 mois ?", "coûte accès tour Nord 12 mois"],
  ["Internet 100 Mbps price", "Internet 100 100M 100Mbps price"],
  ["Internet 100M price", "Internet 100 100M 100Mbps price"],
  ["2.5G router with 50 GB", "2.5 2.5G 2.5Gbps router 50 50GB"],
  ["Who leads IT at the WHO?", "leads IT WHO"],
  ["WHO IS THE CHAIR?", "CHAIR"],
  ["What is it?", "What is it?"],
]) {
  test(`“${question}” is searched by its words as “${words}”`, () => assert.equal(wordQuery(question), words));
}
