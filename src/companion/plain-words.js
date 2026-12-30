// Plain-language wording shared by the HUD and the companion page.
// It only rewords what the server already returned: it never decides an outcome, and anything it does
// not recognise is returned unchanged (or as null) so the caller can fall back to the original text.
(function (root) {
  'use strict';

  const OPERATIONS = {
    'system:get_os_info': 'Read system details',
    'system:get_memory_info': 'Check memory',
    'system:get_battery_status': 'Check battery',
    'system:get_disk_space': 'Check disk space',
    'app:launch': 'Open an app',
    'app:close': 'Close an app',
    'app:inventory': 'List installed apps',
    'memory:save': 'Save a memory',
    'memory:list': 'List memories',
    'memory:update': 'Correct a memory',
    'memory:delete': 'Delete a memory',
    'schedule:create': 'Create a schedule',
    'schedule:list': 'List schedules',
    'schedule:cancel': 'Cancel a schedule',
    'gateway:site_create': 'Create an API key',
    'gateway:site_revoke': 'Revoke an API key',
    'terminal:run': 'Run a terminal command',
    'desktop:launch_and_type': 'Open an app and type text',
    'screen:observe': 'Look at the screen',
    'screen:read_text': 'Read text on the screen',
    'comms:handoff_email': 'Prepare an email',
    'comms:handoff_whatsapp': 'Prepare a WhatsApp message',
    'whatsapp:send_message': 'Send a WhatsApp message',
    'whatsapp:send_file': 'Send a file on WhatsApp',
  };

  const EVENTS = {
    REQUEST_RECEIVED: 'Request received',
    APPROVAL_REQUESTED: 'Approval needed',
    APPROVAL_GRANTED: 'You approved an action',
    APPROVAL_REJECTED: 'You denied an action',
    EXECUTION_STARTED: 'Started',
    EXECUTION_COMPLETED: 'Finished',
    EXECUTION_FAILED: 'Failed',
    SESSION_CREATED: 'Device signed in',
    DEVICE_ENROLLED: 'Device added',
    DEVICE_REVOKED: 'Device removed',
    ENROLLMENT_CHALLENGE_CREATED: 'Device setup started',
  };

  const STATES = {
    CREATED: 'Waiting to start',
    APPROVED: 'Approved',
    AWAITING_APPROVAL: 'Waiting for your approval',
    EXECUTING: 'Running',
    PAUSED: 'Paused, you have control',
    COMPLETED: 'Completed',
    PARTIAL: 'Partly done',
    FAILED: 'Failed',
    REJECTED: 'Not allowed or denied',
    EXPIRED: 'Approval expired',
    CANCELLED: 'Cancelled',
    AWAITING_RECOVERY: 'Needs your review',
    INTERRUPTED: 'Interrupted, needs your review',
  };

  const own = (map, key) => (Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined);
  const isNumber = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;

  /** "SOME_EVENT" or "group:some_action" as a readable phrase. */
  function humanize(value) {
    const text = String(value || '').replace(/[_:.]+/g, ' ').trim().toLowerCase();
    return text ? text[0].toUpperCase() + text.slice(1) : '';
  }

  const describeOperation = (operation) => own(OPERATIONS, operation) || humanize(operation) || 'Task';
  const describeState = (state) => own(STATES, state) || humanize(state) || 'Unknown';

  function describeEvent(eventType, details) {
    const label = own(EVENTS, eventType) || humanize(eventType) || 'Event';
    const operation = details && typeof details.operation === 'string' ? details.operation : '';
    return operation ? label + ': ' + describeOperation(operation).toLowerCase() : label;
  }

  function size(bytes) {
    const gb = bytes / 1024 ** 3;
    if (gb >= 1024) return (gb / 1024).toFixed(1) + ' TB';
    return (gb >= 100 ? Math.round(gb) : gb.toFixed(1)) + ' GB';
  }

  function duration(seconds) {
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const part = (count, unit) => count + ' ' + unit + (count === 1 ? '' : 's');
    if (days) return part(days, 'day') + (hours ? ' ' + part(hours, 'hour') : '');
    if (hours) return part(hours, 'hour') + (minutes ? ' ' + part(minutes, 'minute') : '');
    return part(minutes, 'minute');
  }

  const RESULTS = {
    'system:get_memory_info': (d) => (isNumber(d.usedBytes) && isNumber(d.totalBytes) && d.totalBytes > 0
      ? `Memory is ${Math.round((d.usedBytes / d.totalBytes) * 100)}% used: ${size(d.usedBytes)} of ${size(d.totalBytes)}, ${size(d.totalBytes - d.usedBytes)} free.` : null),
    'system:get_disk_space': (d) => (isNumber(d.freeBytes) && isNumber(d.totalBytes) && d.totalBytes > 0
      ? `Drive ${String(d.drive || '').toUpperCase() || 'space'} has ${size(d.freeBytes)} free of ${size(d.totalBytes)} (${Math.round((d.freeBytes / d.totalBytes) * 100)}% free).` : null),
    'system:get_battery_status': (d) => {
      const battery = Array.isArray(d) ? d[0] : d;
      if (!battery) return null;
      if (!isNumber(battery.EstimatedChargeRemaining)) return typeof battery.status === 'string' ? battery.status + '.' : null;
      // Win32_Battery: 1 means discharging, 2 means connected to power. Other codes are left unsaid.
      const power = battery.BatteryStatus === 1 ? ', running on battery' : battery.BatteryStatus === 2 ? ', plugged in' : '';
      return `Battery is at ${battery.EstimatedChargeRemaining}%${power}.`;
    },
    'system:get_os_info': (d) => {
      if (typeof d.platform !== 'string') return null;
      const name = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }[d.platform] || d.platform;
      return `This computer runs ${name}${d.release ? ' (version ' + d.release + ')' : ''}${isNumber(d.uptimeSeconds) ? ' and has been on for ' + duration(d.uptimeSeconds) : ''}.`;
    },
  };

  const VERIFIED = /^Operation outcome successfully verified \(([a-z]+:[a-z_]+)\)$/;

  const NEEDS_APPROVAL = /^Operation '([a-z]+:[a-z_]+)' requires explicit approval \(Risk: ([A-Z]+)\)$/;

  /** Turn the generic "verified (operation)" message into an answer, and the approval reason into a sentence. Any other message is returned as it is. */
  function describeResult(message, data) {
    const approval = NEEDS_APPROVAL.exec(String(message || ''));
    if (approval && own(OPERATIONS, approval[1])) return `This would ${describeOperation(approval[1]).toLowerCase()} (${approval[2].toLowerCase()} risk).`;
    const operation = VERIFIED.exec(String(message || ''))?.[1];
    if (!operation) return message;
    const describe = own(RESULTS, operation);
    const answer = describe && data && typeof data === 'object' ? describe(data) : null;
    return answer || 'Done and checked: ' + describeOperation(operation).toLowerCase() + '.';
  }

  root.JarvisPlainWords = Object.freeze({ describeOperation, describeState, describeEvent, describeResult });
})(typeof window === 'undefined' ? globalThis : window);
