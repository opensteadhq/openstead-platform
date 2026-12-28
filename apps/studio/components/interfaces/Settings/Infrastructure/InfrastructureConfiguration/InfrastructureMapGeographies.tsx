import { Geographies, Geography } from 'react-simple-maps'

import GeographyData from './MapData.json'

export function InfrastructureMapGeographies() {
  return (
    <Geographies geography={GeographyData}>
      {({ geographies }) =>
        geographies.map((geo) => (
          <Geography
            key={geo.rsmKey}
            geography={geo}
            strokeWidth={0.3}
            pointerEvents="none"
            className="fill-gray-800 stroke-gray-900 dark:fill-gray-300 dark:stroke-gray-200"
          />
        ))
      }
    </Geographies>
  )
}
