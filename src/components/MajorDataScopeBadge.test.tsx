import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { MajorDataScopeBadge } from './MajorDataScopeBadge';

afterEach(() => {
  cleanup();
});

describe('MajorDataScopeBadge', () => {
  it('回退到母体校名时展示「按 XX 校级数据」', () => {
    render(<MajorDataScopeBadge scope="school" parentSchoolName="电子科技大学" />);

    expect(screen.getByText('按 电子科技大学 校级数据')).toBeTruthy();
  });

  it('缺少母体校名时退回通用文案，不展示空校名', () => {
    render(<MajorDataScopeBadge scope="school" />);

    expect(screen.getByText('校级数据')).toBeTruthy();
  });

  it('按含校区校名直接命中（campus）时不展示徽标', () => {
    const { container } = render(<MajorDataScopeBadge scope="campus" parentSchoolName="电子科技大学" />);

    expect(container.firstChild).toBeNull();
  });

  it('未标注口径（undefined）时不展示徽标', () => {
    const { container } = render(<MajorDataScopeBadge />);

    expect(container.firstChild).toBeNull();
  });
});
