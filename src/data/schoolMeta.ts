// 院校数据相关的轻量元信息（省份、地区分组、层次、性质）。
// 与 src/data/schoolData.ts（约 1MB 的投档线明细）分开，避免首屏为了几个
// 常量而把整份明细数据打进主包；明细数据请通过 schoolDataLoader 按需加载。

export interface SchoolScore {
  code: string;
  name: string;
  subject: number;
  subject_requirement?: string | null;
  province: string;
  level: string;
  nature: '公办' | '民办' | '中外合作办学';
  region: string;
  score2026?: number | null;
  score2025: number | null;
  score2024: number | null;
  score2023: number | null;
  /** v7 稳定组 uid（由数据层下发；旧静态数据没有该字段） */
  groupUid?: string | null;
  /** v7 uid 状态：锚定 / 年度域；缺失时影子按 skipped 处理 */
  uidStatus?: 'anchored' | 'annual_domain' | null;
}

export interface RegionGroup {
  name: string;
  provinces: string[];
}

export const PROVINCES = [
  '上海',
  '云南',
  '其他',
  '内蒙古',
  '北京',
  '吉林',
  '四川',
  '天津',
  '宁夏',
  '安徽',
  '山东',
  '山西',
  '广东',
  '广西',
  '新疆',
  '江苏',
  '江西',
  '河北',
  '河南',
  '浙江',
  '海南',
  '湖北',
  '湖南',
  '甘肃',
  '福建',
  '贵州',
  '辽宁',
  '重庆',
  '陕西',
  '青海',
  '黑龙江',
];

export const REGION_GROUPS: RegionGroup[] = [
  {
    name: '华东',
    provinces: ['上海', '江苏', '浙江', '安徽', '福建', '江西', '山东'],
  },
  {
    name: '华北',
    provinces: ['北京', '天津', '河北', '山西', '内蒙古'],
  },
  {
    name: '华南',
    provinces: ['广东', '广西', '海南'],
  },
  {
    name: '华中',
    provinces: ['河南', '湖北', '湖南'],
  },
  {
    name: '西南',
    provinces: ['重庆', '四川', '贵州', '云南'],
  },
  {
    name: '西北',
    provinces: ['陕西', '甘肃', '青海', '宁夏', '新疆'],
  },
  {
    name: '东北',
    provinces: ['辽宁', '吉林', '黑龙江'],
  },
];

export const SCHOOL_LEVELS = ['985', '211', '双一流', '普通本科'];

export const SCHOOL_NATURES = ['公办', '民办', '中外合作办学'];

export const AVAILABLE_REGIONS = [
  '北京', '天津', '上海', '重庆',
  '河北', '山西', '辽宁', '吉林', '黑龙江',
  '江苏', '浙江', '安徽', '福建', '江西', '山东',
  '河南', '湖北', '湖南', '广东', '广西',
  '海南', '四川', '贵州', '云南',
  '陕西', '甘肃', '青海', '宁夏', '新疆',
  '内蒙古', '西藏',
];
