/*
 * TraceBudget — pure analysis engine.
 *
 * Finds repeated read-only calls in an agent trace, replays safe cache
 * decisions, and reports how many input tokens a cache could have avoided
 * without ever hiding a changed result.
 *
 * Rules (fail closed everywhere):
 *   - Only successful, explicitly cacheable reads count.
 *   - Cache key: tenant + session + operation + canonical (key-order
 *     independent) arguments + data revision.
 *   - A repeat is avoidable only if the earlier read has a result digest
 *     and the repeat has the same digest.
 *   - Any successful or failed write clears that tenant's cache.
 *   - Missing metadata, errors, changed results or malformed events never
 *     support a cache decision.
 *   - Writes are never suggested to be suppressed.
 *
 * No dependencies. Usable in the browser (window.TraceBudget) and in Node
 * (require('./tracebudget.js')). Never renders anything itself; the UI layer
 * renders all strings as text.
 */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.TraceBudget = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function nonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
  }

  /* Canonical form of a JSON value: object keys sorted recursively, so
   * {"id":"A","version":2} and {"version":2,"id":"A"} produce the same key. */
  function canonicalValue(value) {
    if (value === null) return 'null';
    if (Array.isArray(value)) {
      return '[' + value.map(canonicalValue).join(',') + ']';
    }
    if (typeof value === 'object') {
      var parts = Object.keys(value).sort().map(function (k) {
        return JSON.stringify(k) + ':' + canonicalValue(value[k]);
      });
      return '{' + parts.join(',') + '}';
    }
    return JSON.stringify(value);
  }

  function canonicalizeArgs(args) {
    return canonicalValue(args === undefined ? null : args);
  }

  /* Hard schema check. Returns a plain-language reason string, or null when
   * the event is structurally valid. Missing revision or digest on a read is
   * NOT malformed — it is a valid event that fails closed at decision time. */
  function validateEvent(ev) {
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) {
      return 'event is not a JSON object';
    }
    if (ev.kind !== 'read' && ev.kind !== 'write') {
      return 'kind must be "read" or "write"';
    }
    if (!nonEmptyString(ev.tenant)) return 'tenant must be a non-empty string';
    if (!nonEmptyString(ev.session)) return 'session must be a non-empty string';
    if (!nonEmptyString(ev.op)) return 'op must be a non-empty string';
    if (!ev.args || typeof ev.args !== 'object' || Array.isArray(ev.args)) {
      return 'args must be a JSON object';
    }
    if (typeof ev.success !== 'boolean') {
      return 'success must be true or false';
    }
    if (typeof ev.inputTokens !== 'number' || !isFinite(ev.inputTokens) || ev.inputTokens < 0) {
      return 'inputTokens must be a number of 0 or more';
    }
    if (ev.kind === 'read') {
      if (typeof ev.cacheable !== 'boolean') {
        return 'cacheable must be true or false';
      }
      if ('digest' in ev && !nonEmptyString(ev.digest)) {
        return 'digest, when present, must be a non-empty string';
      }
      if ('revision' in ev && !nonEmptyString(ev.revision)) {
        return 'revision, when present, must be a non-empty string';
      }
    }
    return null;
  }

  /* Analyze a JSONL trace. Returns { totals, rows } where rows carries one
   * plain-language decision per line. Totals split observed measurements
   * (what the trace really shows) from the counterfactual estimate
   * (avoidableTokens), which the UI must present separately. */
  function analyze(traceText) {
    var text = String(traceText === null || traceText === undefined ? '' : traceText);
    var lines = text.split(/\r?\n/);
    var rows = [];
    var totals = {
      readCalls: 0,
      writeCalls: 0,
      malformedLines: 0,
      nonQualifyingReads: 0,
      observedReadTokens: 0,
      observedTotalTokens: 0,
      avoidableCalls: 0,
      avoidableTokens: 0,
      unsafeRepeats: 0
    };
    /* tenant -> { cacheKey -> { line, digest } } */
    var tenantCaches = {};

    for (var i = 0; i < lines.length; i++) {
      var lineNo = i + 1;
      var raw = lines[i];
      if (raw.trim() === '') continue; // blank lines are ignored, not malformed

      var ev = null;
      var reason = null;
      try {
        ev = JSON.parse(raw);
      } catch (e) {
        reason = 'not valid JSON: ' + e.message;
      }
      if (reason === null) reason = validateEvent(ev);

      if (reason !== null) {
        /* Fail closed: an unknown event could be a write for any tenant,
         * so all cache state from earlier lines is discarded. */
        tenantCaches = {};
        totals.malformedLines++;
        rows.push({
          line: lineNo,
          status: 'malformed',
          reason: reason,
          event: null,
          decision: 'malformed',
          avoidableTokens: 0,
          explanation:
            'Malformed event on line ' + lineNo + ': ' + reason +
            '. Failing closed: this event is reported, its tokens are excluded from the observed totals, ' +
            'and — because an unknown event could be a write for any tenant — all cache state from earlier ' +
            'lines is discarded. Malformed events never support a cache decision.'
        });
        continue;
      }

      if (ev.kind === 'write') {
        totals.writeCalls++;
        totals.observedTotalTokens += ev.inputTokens;
        var outcome = ev.success ? 'Successful' : 'Failed';
        tenantCaches[ev.tenant] = {}; // any write, successful or failed, clears the tenant cache
        rows.push({
          line: lineNo,
          status: 'ok',
          reason: null,
          event: {
            kind: 'write',
            tenant: ev.tenant,
            session: ev.session,
            op: ev.op,
            argsCanonical: canonicalizeArgs(ev.args),
            revision: null,
            digest: null,
            success: ev.success,
            cacheable: null,
            inputTokens: ev.inputTokens
          },
          decision: 'write',
          avoidableTokens: 0,
          explanation:
            outcome + ' write to tenant ' + ev.tenant + ' (operation ' + ev.op + '). ' +
            'Writes must always run — TraceBudget never suggests skipping or suppressing a write. ' +
            'Any write, successful or failed, clears tenant ' + ev.tenant + "'s cache, " +
            'so later reads for this tenant must fetch fresh data.'
        });
        continue;
      }

      /* Read. Observed tokens are counted for every schema-valid read,
       * successful or not — that is what the trace really shows. */
      totals.readCalls++;
      totals.observedReadTokens += ev.inputTokens;
      totals.observedTotalTokens += ev.inputTokens;

      var argsCanonical = canonicalizeArgs(ev.args);
      var row = {
        line: lineNo,
        status: 'ok',
        reason: null,
        event: {
          kind: 'read',
          tenant: ev.tenant,
          session: ev.session,
          op: ev.op,
          argsCanonical: argsCanonical,
          revision: nonEmptyString(ev.revision) ? ev.revision : null,
          digest: nonEmptyString(ev.digest) ? ev.digest : null,
          success: ev.success,
          cacheable: ev.cacheable,
          inputTokens: ev.inputTokens
        },
        decision: 'read-not-qualifying',
        avoidableTokens: 0,
        explanation: ''
      };

      var failures = [];
      if (ev.success !== true) failures.push('the call was not successful');
      if (ev.cacheable !== true) failures.push('the trace does not mark this read as explicitly cacheable');
      if (!nonEmptyString(ev.revision)) failures.push('no data revision was recorded');
      if (!nonEmptyString(ev.digest)) {
        failures.push('no result digest was recorded, so nothing proves a cached copy would have matched');
      }

      if (failures.length > 0) {
        totals.nonQualifyingReads++;
        row.explanation =
          'Fail closed: ' + failures.join('; ') + '. ' +
          'This read can never be counted as avoidable, and it cannot act as a cached result for later reads.';
        rows.push(row);
        continue;
      }

      var cache = tenantCaches[ev.tenant] || (tenantCaches[ev.tenant] = {});
      var key = JSON.stringify([ev.tenant, ev.session, ev.op, argsCanonical, ev.revision]);
      var prior = cache[key];

      if (!prior) {
        row.decision = 'read-anchor';
        row.explanation =
          'First qualifying read for this cache key (tenant ' + ev.tenant + ', session ' + ev.session +
          ', operation ' + ev.op + ', data revision ' + ev.revision + '). ' +
          'It did the real work; a later identical read could have reused its result. ' +
          'Nothing is avoidable on this call itself.';
      } else if (prior.digest === ev.digest) {
        row.decision = 'read-avoidable';
        row.avoidableTokens = ev.inputTokens;
        totals.avoidableCalls++;
        totals.avoidableTokens += ev.inputTokens;
        row.explanation =
          'Repeat of the qualifying read on line ' + prior.line + ': same tenant, session, operation, ' +
          'canonical arguments (argument key order does not matter) and data revision, and the result ' +
          'digest matches (' + ev.digest + ' both times). A cache could have served this repeat, so its ' +
          ev.inputTokens + ' input tokens are counted as estimated avoidable. ' +
          'The call really happened — this is a counterfactual estimate, not a measured saving.';
      } else {
        row.decision = 'read-unsafe-repeat';
        totals.unsafeRepeats++;
        row.explanation =
          'Repeat of the read on line ' + prior.line + ' for the same cache key, but the result digest ' +
          'changed (' + prior.digest + ' to ' + ev.digest + '). The result is different now, so serving the ' +
          'earlier cached copy would have hidden the new data. Counted as an unsafe repeat and never counted avoidable.';
      }
      cache[key] = { line: lineNo, digest: ev.digest };
      rows.push(row);
    }

    return { totals: totals, rows: rows };
  }

  return {
    analyze: analyze,
    canonicalizeArgs: canonicalizeArgs,
    validateEvent: validateEvent
  };
}));
