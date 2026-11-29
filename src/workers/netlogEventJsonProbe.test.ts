import {
  extractSourceId,
  extractSourceTypeId,
  extractTopLevelNumberLikeField,
  extractTopLevelNumericField,
  hasNetlogErrorMarker,
  hasNetlogSourceDependencyMarker,
  canSafelyProbeNetlogEvent,
} from './netlogEventJsonProbe';

describe('netlogEventJsonProbe', () => {
  it('只提取顶层 event.type，不误读 source.type', () => {
    const json = '{"source":{"id":1,"type":20},"type":100,"params":{"type":300}}';

    expect(extractTopLevelNumericField(json, 'type')).toBe(100);
    expect(extractSourceId(json)).toBe(1);
    expect(extractSourceTypeId(json)).toBe(20);
  });

  it('支持顶层 type 出现在 source 前面', () => {
    const json = '{"type":101,"source":{"id":1,"type":21},"params":{}}';

    expect(extractTopLevelNumericField(json, 'type')).toBe(101);
    expect(extractSourceTypeId(json)).toBe(21);
  });

  it('忽略字符串里的 type 文本', () => {
    const json = '{"params":{"message":"\\"type\\":999"},"source":{"type":22},"type":102}';

    expect(extractTopLevelNumericField(json, 'type')).toBe(102);
  });

  it('支持提取顶层字符串数字 time', () => {
    const json = '{"time":"123.5","source":{"id":1,"type":20},"type":100,"params":{"time":"999"}}';

    expect(extractTopLevelNumberLikeField(json, 'time')).toBe(123.5);
    expect(extractTopLevelNumericField(json, 'time')).toBeUndefined();
  });

  it('检测非零错误 marker 和 source dependency marker', () => {
    expect(hasNetlogErrorMarker('{"params":{"net_error":-7}}')).toBe(true);
    expect(hasNetlogErrorMarker('{"params":{"error_code":0}}')).toBe(false);
    expect(hasNetlogErrorMarker('{"params":{"net_error":0,"error_code":42}}')).toBe(true);
    expect(hasNetlogErrorMarker('{"params":{"net_error":"0"}}')).toBe(false);
    expect(hasNetlogSourceDependencyMarker('{"params":{"source_dependency":{"id":1}}}')).toBe(true);
    expect(hasNetlogSourceDependencyMarker('{"params":{"dependencies":[{"id":1}]}}')).toBe(true);
    expect(hasNetlogSourceDependencyMarker('{"params":{"url":"https://example.com"}}')).toBe(false);
  });

  it('never reads a numeric prefix or a nested source as an event field', () => {
    expect(extractTopLevelNumberLikeField('{"time":"12junk"}', 'time')).toBeUndefined();
    expect(extractTopLevelNumberLikeField('{"time":12junk}', 'time')).toBeUndefined();
    expect(extractTopLevelNumberLikeField('{"time":1.25e2}', 'time')).toBe(125);
    expect(extractSourceId('{"params":{"source":{"id":99,"type":1}},"source":{"id":7,"type":2}}')).toBe(7);
    expect(extractSourceId('{"source":{"id":7junk,"type":2}}')).toBeUndefined();
  });

  it('sends unsafe shapes and malformed syntax through full parsing', () => {
    const json = '{"time":"1","type":1,"source":{"id":7,"type":2},"phase":0,"params":{"note":"中文"}}';
    expect(canSafelyProbeNetlogEvent(json)).toBe(true);
    for (const bad of [json.replace('"1"', '"1junk"'), json.replace('"phase":0', '"phase":9'),
      json.replace('"中文"', 'bad'), json.replace('"time":"1"', '"time":"1","time":"2"'),
      json.replace('"note":"中文"', '"source":{"id":99,"type":1}'),
      json.replace('"note":"中文"', '"net_error":-7.5'),
      json.replace('"params":{"note":"中文"}', '"params":null')]) {
      expect(canSafelyProbeNetlogEvent(bad)).toBe(false);
    }
  });
});
